import './helpers/skills-catalog.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogCategory, usageRankings } from '../src/catalog.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { OFFERED_TOOLS, TOOL_DEFINITIONS } from '../src/registry.mjs';

test('rankings group actual successful calls into registered tools and compare equal windows', (t) => {
  let now = new Date('2026-12-09T12:00:00Z');
  const store = new GatewayStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const key = store.createKey({ name: 'Private customer', monthlyLimit: 50 });
  const operation = 'cn.solana.batch_prices';
  const record = (runId, outcome, toolId = operation) => {
    const entry = store.reserveCall({ keyId: key.id, provider: 'coingecko', operation: toolId, runId });
    if (outcome) store.finishCall(entry, { status: outcome });
  };
  record('previous', 'success');
  now = new Date('2026-12-18T12:00:00Z');
  record('one', 'success');
  record('one', 'success');
  record('failed', 'failed');
  record('pending', null);
  record('unknown', 'success', 'ignored.unregistered.tool');
  record('raw', 'success', 'cg.onchain.token_price');

  const composed = 'cn.solana.pool_move_brief';
  store.createQuote({ id: 'ranking-quote', keyId: key.id, toolId: composed, inputHash: 'input-hash', maxProviderCalls: 5,
    maxCostMicros: 0, priceMicros: 0, pricingVersion: 'test', expiresAt: '2026-12-18T12:05:00.000Z' });
  const { run } = store.beginPaidRun({ keyId: key.id, quoteId: 'ranking-quote', inputHash: 'input-hash', idempotencyKey: 'once' });
  record(run.id, 'success', 'cn.solana.candles');
  record(run.id, 'success');
  record(run.id, 'success');

  now = new Date('2026-12-20T12:00:00Z');
  const result = usageRankings({ days: 7, now, readUsage: (window) => store.rankingUsage(window) });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.tools.map(({ toolId, runs, calls, previousRuns, previousCalls }) => [toolId, runs, calls, previousRuns, previousCalls]), [
    [composed, 1, 3, 0, 0], [operation, 1, 2, 1, 1],
  ]);
  // Raw source tools are not offered, so they are neither ranked nor counted as listed.
  assert.equal(result.categories.reduce((total, { listed }) => total + listed, 0), OFFERED_TOOLS.length);
  assert.equal(result.totals.catalog, OFFERED_TOOLS.length);
  assert.ok(TOOL_DEFINITIONS.every(({ id }) => catalogCategory(id)));
  assert.equal(result.totals.calls, 5);
  assert.equal(result.totals.runs, 2);
  const publicData = JSON.stringify(result);
  for (const privateValue of [key.id, key.token, key.name, run.id, 'input-hash']) assert.ok(!publicData.includes(privateValue));
  assert.equal(usageRankings({ days: 30, now, readUsage: (window) => store.rankingUsage(window) }).totals.runs, 3);
});
