import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../src/gateway-store.mjs';
import { pauseWorkspace, resumeWorkspace } from '../src/workspace-controls.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));

test('REST: a test agent key asks Guard, a person approves, and anyone can verify the approval', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nodex-agent-http-'));
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path, { allowTestKeys: true });
  const { session } = store.createRegisteredAccount({ name: 'Desk', email: 'desk@example.test', passwordHash: 'fixture-only', monthlyLimit: 100 });
  const workspace = session.id;
  const ops = store.createIntegrationKey(workspace, { label: 'ops' });
  const agent = store.createIntegrationKey(workspace, {
    label: 'demo agent', kind: 'agent', mode: 'test', dailyActionLimitMicros: 100_000_000, approvalAboveMicros: 50_000_000,
  });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ['src/server.mjs', '--local-test-fixtures'], {
    cwd, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: path, CRYPTONODE_CATALOG: 'compatibility',
      CRYPTONODE_RATE_CARD: JSON.stringify({ version: 'test', tools: { 'pb.solana.guard': 25_000 } }),
      CRYPTONODE_ACCOUNTS: 'false', CRYPTONODE_PUBLIC_ORIGIN: '', CRYPTONODE_TRUSTED_PROXY_IP: '', PRIVY_APP_ID: '', PRIVY_APP_SECRET: '',
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_ATTESTATION_KEY_FILE: '', CG_API_KEY: '', JUPITER_API_KEY: '',
      SOLANA_RPC_URL: 'https://gateway-fixture.invalid/rpc',
    },
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    lines.close();
  });
  const [ready] = await once(lines, 'line');
  const baseUrl = ready.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const call = async (route, { auth = agent, method = 'GET', input, headers = {} } = {}) => {
    const response = await fetch(baseUrl + route, {
      method,
      headers: { ...headers, ...(auth && { authorization: `Bearer ${auth.token}` }), ...(input !== undefined && { 'content-type': 'application/json' }) },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };

  const types = await call('/v1/keys/types', { auth: null });
  assert.deepEqual(types.body.kinds, ['secret', 'agent']);
  assert.ok(!types.body.grantable['live:agent'].includes('approvals:write'));
  const world = (await call('/v1/sandbox', { auth: null })).body;
  assert.ok(world.tokens.some(({ symbol }) => symbol === 'RUGME'));

  const traced = await call('/health', { auth: null, headers: { 'x-request-id': 'agent-run.42' } });
  assert.equal(traced.headers.get('x-request-id'), 'agent-run.42');
  assert.match((await call('/health', { auth: null, headers: { 'x-request-id': 'bad id!' } })).headers.get('x-request-id'), /^[0-9a-f-]{36}$/);

  const text = async (route) => {
    const response = await fetch(baseUrl + route);
    return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
  };
  const llms = await text('/llms.txt');
  assert.match(llms.type, /^text\/plain/);
  for (const expected of [`${baseUrl}/SKILL.md`, 'npx skills add', '/playbooks/pb.solana.guard/SKILL.md']) assert.ok(llms.body.includes(expected), expected);
  const skills = JSON.parse((await text('/.well-known/skills/index.json')).body);
  assert.deepEqual([skills.skills[0].name, skills.skills[0].files], ['tracepier', ['SKILL.md']]);
  assert.ok(skills.skills[0].description.length > 20);
  const installed = await text('/.well-known/skills/nodex/SKILL.md');
  assert.equal(installed.body, (await text('/SKILL.md')).body);
  assert.equal(installed.body, (await text('/.well-known/skills/tracepier/SKILL.md')).body);
  assert.match((await text('/changelog.md')).body, /^# TracePier changelog/);

  const me = (await call('/v1/me')).body;
  assert.deepEqual([me.key.kind, me.key.mode, me.allowance.dailyLimitMicros], ['agent', 'test', 100_000_000]);

  const guard = (input, key) => call('/v1/guard', { method: 'POST', input, headers: { 'idempotency-key': key } });
  const allowed = await guard(world.examples[0].input, 'h-1');
  assert.equal(allowed.status, 200);
  assert.deepEqual([allowed.body.decision.verdict, allowed.body.run.mode, allowed.body.run.billing.chargedMicros], ['allow', 'test', 0]);
  const rug = await guard(world.examples[3].input, 'h-2');
  assert.equal(rug.body.decision.verdict, 'deny');

  const review = await guard(world.examples[2].input, 'h-3');
  assert.equal(review.body.decision.verdict, 'review');
  const approvalId = review.body.approval.id;
  assert.equal((await call('/v1/approvals?status=pending')).body.approvals[0].id, approvalId);
  assert.equal((await call(`/v1/approvals/${approvalId}/approve`, { method: 'POST', input: {} })).body.error.code, 'SECRET_KEY_REQUIRED');
  const approved = await call(`/v1/approvals/${approvalId}/approve`, { auth: ops, method: 'POST', input: { note: 'ok' } });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.approval.decidedBy, 'key:ops');
  assert.equal((await call(`/v1/approvals/${approvalId}`)).body.approval.status, 'approved');
  assert.deepEqual((await call('/v1/approvals/verify', { auth: null, method: 'POST', input: { attestation: approved.body.approval.attestation } })).body, { valid: true });
  const forged = { ...approved.body.approval.attestation, payload: { ...approved.body.approval.attestation.payload, actionValueMicros: 1 } };
  assert.equal((await call('/v1/approvals/verify', { auth: null, method: 'POST', input: { attestation: forged } })).body.valid, false);
  assert.equal((await call('/v1/allowance')).body.allowance.spentTodayMicros, approved.body.approval.valueMicros + allowed.body.decision.agent.actionValueMicros);

  assert.equal((await call('/v1/policy', { method: 'PUT', input: { rules: [] } })).body.error.code, 'SECRET_KEY_REQUIRED');
  assert.equal((await call('/v1/policy', { auth: ops, method: 'PUT', input: { rules: [{ id: 'no-high', action: 'block', when: { riskLevelAtLeast: 'high' } }] } })).body.policy.version, 1);
  assert.equal((await call('/v1/policy/versions')).body.versions[0].createdBy, 'key:ops');
  assert.equal((await call('/v1/webhooks')).body.error.code, 'SECRET_KEY_REQUIRED');
  const hook = await call('/v1/webhooks', { auth: ops, method: 'POST', input: { url: 'https://hooks.example.com/tracepier', events: ['approval.requested'] } });
  assert.equal(hook.status, 201);
  assert.equal((await call(`/v1/webhooks/${hook.body.endpoint.id}/disable`, { auth: ops, method: 'POST', input: {} })).body.endpoint.status, 'disabled');
  assert.ok((await call('/v1/webhooks/events', { auth: null })).body.events.some(({ type }) => type === 'approval.decided'));

  let rpcId = 0;
  const mcp = async (method, params) => (await call('/mcp', {
    method: 'POST', input: { jsonrpc: '2.0', id: ++rpcId, method, params },
    headers: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
  })).body.result;
  await mcp('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agent-test', version: '1.0.0' } });
  const names = (await mcp('tools/list', {})).tools.map(({ name }) => name);
  assert.ok(['get_approval', 'get_allowance', 'get_test_world'].every((name) => names.includes(name)), names.join());
  assert.equal((await mcp('tools/call', { name: 'get_test_world', arguments: {} })).structuredContent.examples.length, 4);
  const asked = (await mcp('tools/call', { name: 'guard_action', arguments: { ...world.examples[2].input, maxCostMicros: 0, idempotencyKey: 'mcp-swap-2' } })).structuredContent;
  assert.deepEqual([asked.decision.verdict, asked.decision.matched.at(-1).ruleId], ['deny', 'agent-daily-limit'], 'the earlier approval used most of the day');
  const checked = (await mcp('tools/call', { name: 'get_approval', arguments: { approvalId } })).structuredContent;
  assert.equal(checked.approval.status, 'approved');
  assert.equal((await mcp('tools/call', { name: 'get_allowance', arguments: {} })).structuredContent.allowance.approvalAboveMicros, 50_000_000);

  pauseWorkspace(store, workspace, { reason: 'drill', actor: 'test' });
  const paused = await call('/v1/me');
  assert.deepEqual([paused.status, paused.body.error.code], [403, 'WORKSPACE_PAUSED']);
  resumeWorkspace(store, workspace, { actor: 'test' });
  assert.equal((await call('/v1/me')).status, 200);
});
