import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../src/gateway-store.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const WALLET = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';

test('REST exposes attestation keys, workspace policy, history, and watches', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cryptonode-trust-http-'));
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path);
  const key = store.createKey({ name: 'Agent', monthlyLimit: 20 });
  const other = store.createKey({ name: 'Other', monthlyLimit: 20 });
  const { session: registered } = store.createRegisteredAccount({
    name: 'Registered', email: 'registered@example.test', passwordHash: 'fixture-only', monthlyLimit: 20,
  });
  const watchAuthor = store.createIntegrationKey(registered.id, { kind: 'agent', scopes: ['watches:write'] });
  store.creditBalance(key.id, { amountMicros: 100_000, reference: 'seed:trust-http' });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: path,
      CRYPTONODE_RATE_CARD: JSON.stringify({ version: 'test', tools: { 'pb.solana.transfer_preflight': 10_000, 'pb.solana.guard': 25_000 } }),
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
  const call = async (route, { auth = key, method = 'GET', input, headers = {} } = {}) => {
    const response = await fetch(baseUrl + route, {
      method,
      headers: { ...headers, ...(auth && { authorization: `Bearer ${auth.token}` }), ...(input !== undefined && { 'content-type': 'application/json' }) },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: response.status, body: await response.json() };
  };

  const health = await call('/health', { auth: null });
  assert.deepEqual(health.body.features, { policies: true, attestations: true, history: true, watches: true, providerKeys: false, coinGeckoManaged: false, catalog: 'playbooks', freeRuns: false });
  const keys = await call('/.well-known/tracepier-attestation.json', { auth: null });
  assert.equal(keys.body.keys[0].alg, 'Ed25519');
  assert.equal((await call('/v1/attestations/keys', { auth: null })).body.keys[0].kid, keys.body.keys[0].kid);
  assert.equal(((await stat(join(directory, 'attestation-ed25519.pem'))).mode & 0o777), 0o600, 'the signing key is private to the service user');
  assert.deepEqual((await call('/v1/attestations/verify', { auth: null, method: 'POST', input: { attestation: { alg: 'none' } } })).body, { valid: false, reason: 'malformed' });

  assert.deepEqual((await call('/v1/policy')).body.policy, { version: 0, updatedAt: null, rules: [] });
  assert.equal((await call('/v1/policy', { auth: null })).status, 401);
  const rules = [{ id: 'no-high', action: 'block', when: { riskLevelAtLeast: 'high' } }];
  assert.equal((await call('/v1/policy', { method: 'PUT', input: { rules } })).body.policy.version, 1);
  assert.equal((await call('/v1/policy', { method: 'PUT', input: { rules: [{ id: 'bad', action: 'block', when: {} }] } })).body.error.code, 'INVALID_POLICY');
  assert.deepEqual((await call('/v1/policy', { auth: other })).body.policy.rules, [], 'policies are per workspace');
  assert.deepEqual((await call('/v1/policy', { method: 'DELETE' })).body.policy.rules, []);

  assert.deepEqual((await call('/v1/playbooks/history?toolId=pb.solana.transfer_preflight')).body.history, []);
  assert.equal((await call('/v1/playbooks/history?toolId=jup.price')).status, 400);
  assert.equal((await call('/v1/runs/00000000-0000-0000-0000-000000000000/diff')).body.error.code, 'HISTORY_NOT_FOUND');

  const created = await call('/v1/watches', { method: 'POST', input: { toolId: 'pb.solana.transfer_preflight', arguments: { recipient: WALLET }, intervalMinutes: 60, webhookUrl: 'https://hooks.example.com/tracepier' } });
  assert.equal(created.status, 201);
  const missingRunScope = await call('/v1/watches', {
    auth: watchAuthor, method: 'POST', input: { toolId: 'pb.solana.transfer_preflight', arguments: { recipient: WALLET } },
  });
  assert.equal(missingRunScope.status, 403);
  assert.equal(missingRunScope.body.error.code, 'INSUFFICIENT_SCOPE');
  assert.match(created.body.webhookSecret, /^whsec_/);
  const { id } = created.body.watch;
  assert.equal((await call('/v1/watches', { method: 'POST', input: { toolId: 'pb.solana.transfer_preflight', arguments: { recipient: WALLET }, webhookUrl: 'https://10.0.0.1/x' } })).body.error.code, 'INVALID_WEBHOOK_URL');
  assert.equal((await call('/v1/watches')).body.watches.length, 1);
  assert.equal((await call(`/v1/watches/${id}`, { auth: other })).status, 404);
  assert.equal((await call(`/v1/watches/${id}/pause`, { method: 'POST', input: {} })).body.watch.status, 'paused');
  assert.equal((await call(`/v1/watches/${id}`)).body.watch.webhook.url, 'https://hooks.example.com/tracepier');
  assert.equal((await call(`/v1/watches/${id}`)).body.watch.webhookSecret, undefined, 'the secret is shown once');
  assert.deepEqual((await call(`/v1/watches/${id}`, { method: 'DELETE' })).body, { deleted: true });

  const webhook = (await call('/v1/webhooks', { method: 'POST', input: { url: 'https://hooks.example.com/v1' } })).body.endpoint;
  const endpoint = `/v1/webhooks/${webhook.id}`;
  assert.equal((await call(endpoint, { method: 'PUT', input: { url: 'https://hooks.example.com/v2', events: [] } })).status, 400);
  assert.equal((await call(endpoint)).body.endpoint.url, 'https://hooks.example.com/v1');
  assert.equal((await call(endpoint, { method: 'PUT', input: { url: 'https://hooks.example.com/v2' } })).status, 200);
  assert.equal(store.db.prepare("SELECT count(*) AS total FROM gateway_audit_events WHERE target = ? AND action = 'webhook.updated'").get(webhook.id).total, 1);

  assert.equal((await call('/v1/guard', { method: 'POST', input: { action: 'transfer', recipient: WALLET } })).status, 400, 'an idempotency key is required');
  const guard = await call('/v1/guard', { method: 'POST', input: { action: 'transfer', recipient: WALLET }, headers: { 'idempotency-key': 'guard-http-1' } });
  assert.equal(guard.status, 200);
  assert.deepEqual([guard.body.decision.verdict, guard.body.run.status, guard.body.run.billing.chargedMicros], ['review', 'failed', 0], 'an unreachable RPC is never cleared or charged');
  assert.ok(guard.body.run.attestation.signature);
  const again = await call('/v1/guard', { method: 'POST', input: { action: 'transfer', recipient: WALLET }, headers: { 'idempotency-key': 'guard-http-1' } });
  assert.deepEqual([again.body.replayed, again.body.run.id], [true, guard.body.run.id]);
});
