import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { handleMcpHttp } from '../src/mcp-http.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { createSandbox, SANDBOX_WORLD } from '../src/sandbox.mjs';

const playbookId = 'pb.solana.token_safety';
const args = SANDBOX_WORLD.playbookExamples.find(row => row.toolId === playbookId).arguments;

function fixture(t) {
  const store = new GatewayStore(':memory:', { allowTestKeys: true });
  t.after(() => store.close());
  const { session, token } = store.createRegisteredAccount({
    name: 'Widget', email: 'widget@example.test', passwordHash: 'fixture', monthlyLimit: 100,
  });
  const key = mode => 'Bearer ' + store.createIntegrationKey(session.id, { mode }).token;
  const sandbox = createSandbox();
  // Both credentials use recorded providers. No requests leave this process.
  const access = Object.fromEntries(['solana', 'coingecko', 'raydium', 'jupiter'].map(name => [name, { name, enabled: true, configured: true }]));
  const gateway = createGateway({ store, client: sandbox.clientForRun(), access });
  const rateCard = parseRateCard(readFileSync(new URL('../config/rate-card-v1.json', import.meta.url), 'utf8'));
  const billing = createPayPerUse({ store, gateway, sandbox, rateCard });
  const call = async (authorization, idempotencyKey, expectedMode) => {
    const params = { name: 'run_playbook', arguments: { playbookId, arguments: args, maxCostMicros: 0, idempotencyKey, expectedMode } };
    const response = await handleMcpHttp(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
    }), { catalog: 'playbooks', billing, authorization });
    const body = await response.json();
    assert.ifError(body.error);
    return body.result;
  };
  return { store, billing, call, testKey: key('test'), liveKey: key('live'), dashboard: store.authorizeCustomerSession(token) };
}

test('widget calls cannot switch data modes or start work on a mismatched key', async t => {
  const { store, call, testKey, liveKey } = fixture(t);
  for (const [key, expected] of [[testKey, 'live'], [liveKey, 'test']]) {
    const result = await call(key, 'mismatch', expected);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'MODE_MISMATCH');
  }
  const invalid = await call(liveKey, 'invalid', 'auto');
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /expectedMode/);
  for (const table of ['gateway_quotes', 'gateway_paid_runs', 'gateway_calls']) {
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0, table);
  }
});

test('matching widget calls and existing callers without expectedMode retain free runs and retries', async t => {
  const { call, testKey, liveKey } = fixture(t);
  for (const [key, mode] of [[testKey, 'test'], [liveKey, 'live']]) {
    const original = await call(key, mode, mode);
    const { run, replayed } = original.structuredContent;
    assert.equal(replayed, false);
    assert.equal(run.status, 'complete');
    assert.equal(run.mode ?? 'live', mode);
    assert.equal(run.billing.chargedMicros, 0);
    const mismatch = await call(key, mode, mode === 'test' ? 'live' : 'test');
    assert.equal(mismatch.structuredContent.error.code, 'MODE_MISMATCH');
    const retry = await call(key, mode);
    assert.equal(retry.structuredContent.replayed, true);
    assert.equal(retry.structuredContent.run.id, run.id);
    const legacy = await call(key, 'legacy-' + mode);
    assert.equal(legacy.structuredContent.run.status, 'complete');
    assert.equal(legacy.structuredContent.run.mode ?? 'live', mode);
  }
});

test('dashboard credentials with no explicit mode are live', async t => {
  const { billing, dashboard } = fixture(t);
  const request = { toolId: playbookId, arguments: args, maxCostMicros: 0 };
  assert.throws(() => billing.runPlaybook(dashboard, 'session', { ...request, expectedMode: 'test' }),
    { name: 'AppError', code: 'MODE_MISMATCH', status: 409 });
  const { run } = await billing.runPlaybook(dashboard, 'session', { ...request, expectedMode: 'live' });
  assert.equal(run.status, 'complete');
  assert.equal(run.mode ?? 'live', 'live');
});
