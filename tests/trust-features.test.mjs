import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createAttestor, resultHash, verifyAttestation } from '../src/attestations.mjs';
import { createGateway } from '../src/gateway.mjs';
import { createEventFeed } from '../src/mcp-events.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { evaluatePolicy, getPolicy, setPolicy, validatePolicyRules } from '../src/policies.mjs';
import { getToolDefinition, prepareTool } from '../src/registry.mjs';
import { diffDigests, diffRun, listSnapshots } from '../src/run-history.mjs';
import { createSandbox, SANDBOX_WORLD } from '../src/sandbox.mjs';
import { createWatches, initializeWatches, isPublicAddress, sendWebhook, signWebhook, validateWebhookUrl } from '../src/watches.mjs';
import { createWebhooks, purgeWebhookHistory } from '../src/webhooks.mjs';
import { listAudit, pauseWorkspace, resumeWorkspace, workspacePause } from '../src/workspace-controls.mjs';
import { JITOSOL, ONCHAIN, SOL, bytes, chain } from './helpers/onchain-fakes.mjs';

const LST = 'pb.solana.lst_health';
const RATE = 1.315386076744;
const ACCESS = {
  coingecko: { name: 'CoinGecko', enabled: true, configured: true },
  solana: { name: 'Solana RPC', enabled: true, configured: true },
  jupiter: { name: 'Jupiter', enabled: true, configured: true },
  raydium: { name: 'Raydium', enabled: true, configured: true },
};

// A switchable upstream: healthy, or a stale pool trading at a discount.
function upstream(state) {
  const accounts = { [ONCHAIN.jitoStakePool.address]: { owner: ONCHAIN.jitoStakePool.owner, data: bytes(ONCHAIN.jitoStakePool.slice346) } };
  const build = () => chain({
    accounts, epoch: state.stale ? 1109 : 1107,
    mints: { [JITOSOL]: { decimals: 9, supplyRaw: ONCHAIN.jitoStakePool.mintSupplyRaw } },
    prices: { [JITOSOL]: 200 * RATE * (state.stale ? 0.97 : 1), [SOL]: 200 },
    quotes: (request) => String(Math.round((Number(request.amount) / 1e9) * RATE * (state.stale ? 0.97 : 0.999) * 1e9)),
  });
  const current = () => build();
  return {
    get: (...args) => current().get(...args),
    solana: new Proxy({}, { get: (_, name) => (...args) => current().solana[name](...args) }),
    jupiter: new Proxy({ configured: true }, { get: (target, name) => (name in target ? target[name] : (...args) => current().jupiter[name](...args)) }),
  };
}

function setup({ balance = 1_000_000, attestor = createAttestor(), registered = false, now, lstPrice = 12_000 } = {}) {
  const store = new GatewayStore(':memory:', { now, allowTestKeys: true });
  const workspace = registered
    ? store.createRegisteredAccount({ name: 'Desk', email: 'desk@example.test', passwordHash: 'fixture-only', monthlyLimit: 1_000 }).session
    : store.createKey({ name: 'agent', monthlyLimit: 1_000 });
  const key = registered ? store.createIntegrationKey(workspace.id) : workspace;
  if (balance) store.creditBalance(workspace.id, { amountMicros: balance, reference: `seed:${workspace.id}` });
  const state = { stale: false };
  const gateway = createGateway({ store, client: upstream(state), access: ACCESS });
  const billing = createPayPerUse({ store, gateway, rateCard: parseRateCard(JSON.stringify({
    version: 'test', tools: { [LST]: lstPrice, 'pb.solana.tx_preflight': 12_000 },
  })), attestor, sandbox: createSandbox() });
  return { store, key, workspace, auth: `Bearer ${key.token}`, state, billing, attestor };
}

async function runLst(billing, auth, key) {
  const args = { tokenAddress: JITOSOL };
  const quote = billing.quote(auth, { toolId: LST, arguments: args });
  return (await billing.run(auth, key, { quoteId: quote.id, arguments: args })).run;
}

test('policy rules validate strictly and evaluate to pass, warn, or block', () => {
  const isPlaybook = (id) => getToolDefinition(id)?.kind === 'playbook';
  const rules = validatePolicyRules({ rules: [
    { id: 'no-high', action: 'block', when: { riskLevelAtLeast: 'high' } },
    { id: 'stale-pool', action: 'warn', playbooks: [LST], when: { signal: 'pool_update' } },
    { id: 'disagree', action: 'warn', when: { checkDisagrees: true } },
  ] }, { isPlaybook });
  assert.equal(rules[1].when.severityAtLeast, 'warning');
  for (const bad of [
    { rules: [{ id: 'x', action: 'deny', when: { status: 'partial' } }] },
    { rules: [{ id: 'x', action: 'warn', when: { status: 'partial', checkDisagrees: true } }] },
    { rules: [{ id: 'x', action: 'warn', playbooks: ['cg.onchain.token_price'], when: { status: 'partial' } }] },
    { rules: [{ id: 'x', action: 'warn', when: { status: 'partial' } }, { id: 'x', action: 'warn', when: { status: 'complete' } }] },
    { rules: [], extra: true },
  ]) assert.throws(() => validatePolicyRules(bad, { isPlaybook }), { code: 'INVALID_POLICY' });
  const result = (riskLevel, signals, checks = []) => ({ status: 'complete', data: { playbook: { id: LST }, status: 'complete', riskLevel, signals, checks } });
  const policy = { version: 3, rules };
  assert.equal(evaluatePolicy(policy, LST, result('low', [{ id: 'pool_update', severity: 'ok', title: 'fine' }])).outcome, 'pass');
  const warned = evaluatePolicy(policy, LST, result('elevated', [{ id: 'pool_update', severity: 'warning', title: 'behind' }]));
  assert.deepEqual([warned.outcome, warned.matched[0].ruleId], ['warn', 'stale-pool']);
  assert.equal(evaluatePolicy(policy, LST, result('high', [], [{ field: 'x', agree: false }])).outcome, 'block');
  assert.equal(evaluatePolicy({ version: 1, rules: [rules[1]] }, 'pb.solana.token_safety', result('high', [])), null);
  assert.equal(evaluatePolicy(policy, LST, { status: 'failed', data: {} }), null);
});

test('settled runs carry a policy verdict and an Ed25519 attestation that verifies against the published key', async () => {
  const { store, key, auth, state, billing, attestor } = setup();
  setPolicy(store, key.id, { rules: [{ id: 'no-elevated', action: 'block', when: { riskLevelAtLeast: 'elevated' } }] });
  assert.equal(getPolicy(store, key.id).version, 1);
  const healthy = await runLst(billing, auth, 'lst-1');
  assert.equal(healthy.status, 'complete');
  assert.deepEqual([healthy.result.policy.outcome, healthy.result.policy.version], ['pass', 1]);
  const { keys } = attestor.publicKeys();
  assert.equal(healthy.attestation.kid, keys[0].kid);
  assert.equal(healthy.attestation.payload.resultHash, resultHash(healthy.result));
  assert.equal(healthy.attestation.payload.chargedMicros, 12_000);
  assert.deepEqual(verifyAttestation(healthy.attestation, keys, healthy.result), { valid: true, resultMatches: true });
  const tampered = structuredClone(healthy.result);
  tampered.data.riskLevel = 'high';
  assert.equal(verifyAttestation(healthy.attestation, keys, tampered).resultMatches, false);
  assert.equal(verifyAttestation({ ...healthy.attestation, payload: { ...healthy.attestation.payload, chargedMicros: 0 } }, keys).valid, false);
  assert.equal(verifyAttestation(healthy.attestation, createAttestor().publicKeys().keys).reason, 'unknown_key');
  assert.deepEqual(billing.getRun(auth, healthy.id).attestation, healthy.attestation, 'the stored attestation is returned on read');

  state.stale = true;
  const stale = await runLst(billing, auth, 'lst-2');
  assert.equal(stale.result.data.riskLevel, 'high');
  assert.equal(stale.result.policy.outcome, 'block');
  assert.equal(stale.billing.chargedMicros, 12_000, 'a blocked result is still delivered and charged');
});

test('history keeps a digest per Playbook run and the diff reports what changed', async () => {
  const { store, key, auth, state, billing } = setup();
  const first = await runLst(billing, auth, 'h-1');
  assert.equal(diffRun(store, key.id, first.id).previousRunId, null);
  state.stale = true;
  const second = await runLst(billing, auth, 'h-2');
  const diff = diffRun(store, key.id, second.id);
  assert.equal(diff.previousRunId, first.id);
  assert.deepEqual([diff.changed, diff.materialChange, diff.riskLevel], [true, true, { from: 'low', to: 'high' }]);
  assert.ok(diff.signals.changed.some(({ id, from, to }) => id === 'pool_update' && from.severity === 'ok' && to.severity === 'critical'));
  const history = listSnapshots(store, key.id, { toolId: LST });
  assert.deepEqual(history.map(({ runId }) => runId), [second.id, first.id]);
  assert.equal(history[0].subjectHash, history[1].subjectHash);
  assert.equal(listSnapshots(store, key.id, { subjectHash: history[0].subjectHash, limit: 1 }).length, 1);
  assert.throws(() => diffRun(store, key.id, '00000000-0000-0000-0000-000000000000'), { code: 'HISTORY_NOT_FOUND' });
  const same = diffDigests({ status: 'complete', riskLevel: 'low', signals: [{ id: 'a', severity: 'ok', value: 1 }], checks: [] }, { status: 'complete', riskLevel: 'low', signals: [{ id: 'a', severity: 'ok', value: 2 }], checks: [] });
  assert.deepEqual([same.changed, same.materialChange, same.signals.changed.length], [false, false, 1]);
});

test('Playbook history uses only the same execution mode to choose a baseline', async () => {
  let clock = Date.now();
  const { store, workspace, auth, billing } = setup({ registered: true, now: () => new Date(clock) });
  const sandboxKey = store.createIntegrationKey(workspace.id, { mode: 'test' });
  const first = await runLst(billing, auth, 'live-history-first');
  clock += 1_000;
  const recorded = await runLst(billing, `Bearer ${sandboxKey.token}`, 'sandbox-history');
  clock += 1_000;
  const second = await runLst(billing, auth, 'live-history-second');
  assert.equal(recorded.mode, 'test');
  assert.equal(diffRun(store, workspace.id, recorded.id).previousRunId, null);
  assert.equal(diffRun(store, workspace.id, second.id).previousRunId, first.id);
  assert.deepEqual(listSnapshots(store, workspace.id).map(({ runId }) => runId), [second.id, recorded.id, first.id]);
});

test('webhook URLs must be public HTTPS names and resolved addresses must be public', async () => {
  assert.equal(validateWebhookUrl('https://hooks.example.com/tracepier?x=1'), 'https://hooks.example.com/tracepier?x=1');
  for (const bad of ['http://hooks.example.com', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://api.internal/x', 'https://user:pw@hooks.example.com', 'https://hooks.example.com:22/x', 'ftp://x.com']) {
    assert.throws(() => validateWebhookUrl(bad), { code: 'INVALID_WEBHOOK_URL' }, bad);
  }
  for (const address of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '100.64.0.1', '192.168.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '0.0.0.0']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);
  await assert.rejects(
    sendWebhook('https://hooks.example.com/x', { body: '{}', headers: {} }, { resolve: async () => [{ address: '169.254.169.254', family: 4 }] }),
    { code: 'WEBHOOK_ADDRESS_BLOCKED' },
  );
});

test('webhook deadline includes DNS resolution', async () => {
  await assert.rejects(
    sendWebhook('https://hooks.example.com/x', { body: '{}', headers: {} }, { resolve: () => new Promise(() => {}), timeoutMs: 20 }),
    { code: 'WEBHOOK_TIMEOUT' },
  );
});

test('registered watch delegation needs scoped authority and ends with its author key', async () => {
  const { store, workspace, key, auth, billing } = setup({ registered: true });
  const received = [];
  const send = async (url) => { received.push(url); return { status: 204 }; };
  const webhooks = createWebhooks({ store, deliver: send, watchDeliveryState: (...args) => watches.deliveryState(...args) });
  const watches = createWatches({
    store, billing, getToolDefinition, prepareTool, deliver: send, emit: webhooks.emit,
    skip: (workspaceId) => workspacePause(store, workspaceId).paused,
  });
  const input = { toolId: LST, arguments: { tokenAddress: JITOSOL }, notify: 'every', webhookUrl: 'https://watch.example.com/nodex' };
  const scopedKey = store.createIntegrationKey(workspace.id, { kind: 'agent', scopes: ['watches:write'] });
  const scoped = store.authenticateCredential(`Bearer ${scopedKey.token}`);
  assert.throws(() => watches.create(workspace.id, input, { credential: scoped }), { code: 'INSUFFICIENT_SCOPE' });
  const agentKey = store.createIntegrationKey(workspace.id, { kind: 'agent', scopes: ['watches:write', 'playbooks:run', 'runs:read', 'policy:read'] });
  const agent = store.authenticateCredential(`Bearer ${agentKey.token}`);
  assert.throws(() => watches.create(workspace.id, input, { credential: agent }), { code: 'SECRET_KEY_REQUIRED' });
  const { endpoint } = webhooks.create(workspace.id, { url: 'https://workspace.example.com/nodex', events: ['watch.result'] });
  const owner = store.authenticateCredential(auth);
  const { watch } = watches.create(workspace.id, input, { credential: owner, actor: 'key:owner' });
  assert.equal(watch.ownerIntegrationId, undefined);
  assert.equal((await watches.runDue())[0].status, 'complete');
  assert.equal(watches.get(workspace.id, watch.id).deliveries[0].status, 'pending');
  pauseWorkspace(store, workspace.id, { actor: 'dashboard' });
  assert.equal(await watches.deliverDue(), 0);
  assert.equal(await webhooks.deliverDue(), 0);
  resumeWorkspace(store, workspace.id, { actor: 'dashboard' });
  store.revokeIntegrationKey(workspace.id, key.id);
  await watches.deliverDue();
  await webhooks.deliverDue();
  assert.deepEqual(received, [], 'neither delivery queue sends after the originating key is revoked');
  assert.equal(webhooks.get(workspace.id, endpoint.id).deliveries[0].lastError, 'WATCH_AUTHORIZATION_REQUIRED');
  assert.equal(watches.get(workspace.id, watch.id).deliveries[0].lastError, 'WATCH_AUTHORIZATION_REQUIRED');
  store.db.prepare('UPDATE gateway_watches SET next_run_at = ? WHERE id = ?').run(new Date(Date.now() - 1_000).toISOString(), watch.id);
  assert.equal((await watches.runDue())[0].error, 'WATCH_KEY_INACTIVE');
  assert.equal(watches.get(workspace.id, watch.id).status, 'paused');
  assert.ok(listAudit(store, workspace.id).some(({ action, target }) => action === 'watch.created' && target === watch.id));
});

test('watch migration pauses unattributed registered jobs and clears only signed transaction arguments', () => {
  const { store, workspace, auth, billing } = setup({ registered: true });
  const credential = store.authenticateCredential(auth);
  const watches = createWatches({ store, billing, getToolDefinition, prepareTool });
  const args = SANDBOX_WORLD.playbookExamples.find(({ toolId }) => toolId === 'pb.solana.tx_preflight').arguments;
  const unsigned = Buffer.from(args.transaction, 'base64');
  unsigned[1] = 1;
  const signed = { transaction: unsigned.toString('base64') };
  assert.throws(() => watches.create(workspace.id, { toolId: 'pb.solana.tx_preflight', arguments: signed }, { credential }), { code: 'INVALID_ARGUMENT' });
  const { watch: preflight } = watches.create(workspace.id, { toolId: 'pb.solana.tx_preflight', arguments: args }, { credential });
  const { watch: lst } = watches.create(workspace.id, { toolId: LST, arguments: { tokenAddress: JITOSOL } }, { credential });
  store.db.prepare("UPDATE gateway_watches SET owner_integration_id = NULL").run();
  store.db.prepare('UPDATE gateway_watches SET arguments_json = ? WHERE id = ?').run(JSON.stringify(signed), preflight.id);
  initializeWatches(store.db);
  const quarantined = watches.get(workspace.id, preflight.id);
  assert.equal(quarantined.pauseReason, 'SIGNED_TRANSACTION_REMOVED');
  assert.equal(quarantined.arguments.transaction, undefined);
  assert.equal(watches.get(workspace.id, lst.id).pauseReason, 'WATCH_AUTHORIZATION_REQUIRED');
  assert.equal(watches.setStatus(workspace.id, lst.id, 'active', { credential }).status, 'active');
});

test('webhook changes and audit commit together, and pending events do not reroute', async () => {
  const { store, key } = setup();
  const received = [];
  const webhooks = createWebhooks({ store, deliver: async (url) => { received.push(url); return { status: 204 }; } });
  const originalUrl = 'https://first.example.com/nodex';
  const newUrl = 'https://second.example.com/nodex';
  const { endpoint } = webhooks.create(key.id, { url: originalUrl });
  webhooks.emit(key.id, 'run.settled', { status: 'complete' });
  assert.throws(() => webhooks.update(key.id, endpoint.id, { url: newUrl, description: false }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => webhooks.update(key.id, endpoint.id, { url: newUrl }, { audit: () => { throw Error('audit fixture failure'); } }), /audit fixture failure/);
  assert.equal(webhooks.get(key.id, endpoint.id).url, originalUrl);
  assert.equal(webhooks.get(key.id, endpoint.id).deliveries[0].status, 'pending');
  webhooks.update(key.id, endpoint.id, { url: newUrl });
  await webhooks.deliverDue();
  assert.equal(webhooks.get(key.id, endpoint.id).deliveries[0].lastError, 'ENDPOINT_CHANGED');
  webhooks.emit(key.id, 'run.settled', { status: 'complete' });
  await webhooks.deliverDue();
  assert.deepEqual(received, [newUrl]);
  const expired = '2020-01-01T00:00:00.000Z';
  store.db.prepare('UPDATE gateway_webhook_events SET created_at = ?').run(expired);
  store.db.prepare('UPDATE gateway_webhook_deliveries SET created_at = ?').run(expired);
  purgeWebhookHistory(store);
  assert.deepEqual(webhooks.get(key.id, endpoint.id).deliveries, []);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM gateway_webhook_events').get().count, 0);
});

test('a watch re-runs its Playbook, signs a webhook on change, retries failures, and pauses without funds', async () => {
  const { store, key, state, billing } = setup();
  const sent = [];
  let reply = 500;
  const watches = createWatches({ store, billing, getToolDefinition, prepareTool, deliver: async (url, message) => { sent.push({ url, ...message }); return { status: reply }; } });
  assert.throws(() => watches.create(key.id, { toolId: 'cg.onchain.token_price', arguments: {} }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watches.create(key.id, { toolId: LST, arguments: { tokenAddress: JITOSOL }, intervalMinutes: 5 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watches.create(key.id, { toolId: LST, arguments: { tokenAddress: JITOSOL }, maxCostMicros: 1 }), { code: 'PRICE_LIMIT_EXCEEDED' });
  const { watch, webhookSecret } = watches.create(key.id, { toolId: LST, arguments: { tokenAddress: JITOSOL }, intervalMinutes: 30, webhookUrl: 'https://hooks.example.com/tracepier', notify: 'material_change' });
  assert.match(webhookSecret, /^whsec_/);
  assert.equal(watches.list(key.id).length, 1);

  const [first] = await watches.runDue();
  assert.equal(first.status, 'complete');
  assert.equal(first.notified, false, 'the first run has nothing to compare with');
  assert.deepEqual(await watches.runDue(), [], 'not due again until the interval passes');

  const makeDue = () => store.db.prepare('UPDATE gateway_watches SET next_run_at = ? WHERE id = ?').run(new Date(Date.now() - 1_000).toISOString(), watch.id);
  state.stale = true;
  makeDue();
  const [second] = await watches.runDue();
  assert.equal(second.notified, true);
  await watches.deliverDue();
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].body);
  assert.deepEqual([body.event, body.changed, body.materialChange, body.run.riskLevel, body.previousRunId], ['watch.result', true, true, 'high', first.runId]);
  assert.ok(body.attestation?.signature);
  const [, timestamp, digest] = sent[0].headers['x-nodex-signature'].match(/^t=(\d+),v1=([a-f0-9]{64})$/);
  assert.equal(digest, createHmac('sha256', webhookSecret).update(`${timestamp}.${sent[0].body}`).digest('hex'));
  assert.equal(sent[0].headers['x-nodex-signature'], signWebhook(webhookSecret, Number(timestamp), sent[0].body));
  let delivery = watches.get(key.id, watch.id).deliveries[0];
  assert.deepEqual([delivery.status, delivery.attempts, delivery.lastError], ['pending', 1, 'HTTP_500']);
  reply = 204;
  store.db.prepare('UPDATE gateway_watch_deliveries SET next_attempt_at = ?').run(new Date(Date.now() - 1_000).toISOString());
  await watches.deliverDue();
  delivery = watches.get(key.id, watch.id).deliveries[0];
  assert.deepEqual([delivery.status, delivery.attempts], ['delivered', 2]);

  assert.equal(watches.setStatus(key.id, watch.id, 'paused').status, 'paused');
  makeDue();
  assert.deepEqual(await watches.runDue(), []);
  assert.equal(watches.setStatus(key.id, watch.id, 'active').status, 'active');

  const poor = setup({ balance: 0 });
  const poorWatches = createWatches({ store: poor.store, billing: poor.billing, getToolDefinition, prepareTool, deliver: async () => ({ status: 200 }) });
  const created = poorWatches.create(poor.key.id, { toolId: LST, arguments: { tokenAddress: JITOSOL }, webhookUrl: 'https://hooks.example.com/x' });
  const [failed] = await poorWatches.runDue();
  assert.equal(failed.error, 'INSUFFICIENT_BALANCE');
  const paused = poorWatches.get(poor.key.id, created.watch.id);
  assert.deepEqual([paused.status, paused.pauseReason, paused.deliveries[0].event], ['paused', 'INSUFFICIENT_BALANCE', 'watch.paused']);
  assert.deepEqual(watches.remove(key.id, watch.id), { deleted: true });
  assert.throws(() => watches.get(key.id, watch.id), { code: 'WATCH_NOT_FOUND' });
});

test('webhook delivery connects only to the pinned address and still verifies the TLS host name', { timeout: 15_000 }, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createServer } = await import('node:https');
  const { postPinned } = await import('../src/watches.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'nodex-webhook-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'), '-subj', '/CN=hooks.example.com', '-addext', 'subjectAltName=DNS:hooks.example.com'], { stdio: 'ignore' });
  if (made.status !== 0) {
    t.skip('openssl is not available');
    return;
  }
  const [key, cert] = await Promise.all([readFile(join(directory, 'key.pem')), readFile(join(directory, 'cert.pem'))]);
  let seen;
  const server = createServer({ key, cert }, (request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => { seen = { host: request.headers.host, body, signature: request.headers['x-nodex-signature'] }; response.writeHead(204).end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const pinned = { address: '127.0.0.1', family: 4 };
  const result = await postPinned(new URL(`https://hooks.example.com:${port}/nodex`), pinned, { body: '{"a":1}', headers: { 'x-nodex-signature': 't=1,v1=00' } }, { ca: cert });
  assert.deepEqual([result.status, seen.host, seen.body, seen.signature], [204, `hooks.example.com:${port}`, '{"a":1}', 't=1,v1=00']);
  await assert.rejects(postPinned(new URL(`https://other.example.com:${port}/x`), pinned, { body: '{}', headers: {} }, { ca: cert }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
});

test('a free scheduled recheck produces a verified Events warning without another run or charge', async t => {
  const { store, key, billing, auth, attestor, state } = setup({balance:0, lstPrice:0});
  t.after(()=>store.close());
  let at = new Date();
  const watches = createWatches({store,billing,getToolDefinition,prepareTool,now:()=>at});
  watches.create(key.id,{toolId:LST,arguments:{tokenAddress:JITOSOL},intervalMinutes:15,maxCostMicros:0});
  const [first] = await watches.runDue();
  const deps = {authorization:auth,billing,authorizeResearch:()=>store.authorize(auth,'playbooks:run')};
  const poll = createEventFeed(store,attestor);
  const request = {name:'playbook.warning',arguments:{runId:first.runId}};
  const { cursor } = poll(deps,request);
  state.stale = true;
  at = new Date(at.getTime()+901000);
  const [next] = await watches.runDue();
  const batch = poll(deps,{...request,cursor});
  assert.equal(batch.events[0].eventId,next.runId);
  assert.ok(batch.events[0].data.evidence.warnings.some(s=>s.severity==='critical'));
  assert.deepEqual(poll(deps,{...request,cursor:batch.cursor}).events,[]);
  assert.equal(store.listPaidRuns(key.id).length,2);
  assert.deepEqual(store.getBalance(key.id),{currency:'USD',availableMicros:0,reservedMicros:0});
});

test('a requested recheck waits, claims once across ticks, and can be cancelled', async () => {
  const { store, key, billing } = setup();
  let at = new Date();
  const watches = createWatches({ store, billing, getToolDefinition, prepareTool, now: () => at });
  const input = { toolId: LST, arguments: { tokenAddress: JITOSOL }, intervalMinutes:15, once:true };
  assert.throws(() => watches.create(key.id, { ...input, once:'yes' }), { code:'INVALID_ARGUMENT' });
  const first = watches.create(key.id, input).watch;
  assert.equal(first.once, true);
  assert.equal(Date.parse(first.nextRunAt) - at.getTime(), 900000);
  assert.throws(() => watches.create(key.id, input), /already pending/);
  assert.deepEqual(await watches.runDue(), []);
  watches.remove(key.id, first.id);
  at = new Date(first.nextRunAt);
  assert.deepEqual(await watches.runDue(), []);
  const next = watches.create(key.id, input).watch;
  at = new Date(next.nextRunAt);
  const results = (await Promise.all([watches.runDue(),watches.runDue()])).flat();
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'complete');
  const [done] = watches.list(key.id);
  assert.equal(done.status, 'paused');
  assert.equal(done.lastRunId, results[0].runId);
  assert.throws(() => watches.setStatus(key.id, next.id, 'active'), /one-time/);
  at = new Date(+at + 3600000);
  assert.deepEqual(await watches.runDue(), []);
  store.close();
});
