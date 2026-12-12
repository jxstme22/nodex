import './helpers/compatibility-catalog.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { discoverTools } from '../src/discovery.mjs';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { PoolWatchStore } from '../src/pool-watch-store.mjs';
import { executeTool } from '../src/registry.mjs';
import { POOL_WATCH_TOOLS } from '../src/tools/pool-watch.mjs';

const [watch, survival] = POOL_WATCH_TOOLS;
const POOL_A = 'A'.repeat(32);
const POOL_B = 'B'.repeat(32);
const POOL_C = 'C'.repeat(32);
const LAUNCH = '2026-12-01T00:00:00.000Z';
const BASE_MINT = '8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump';
const QUOTE_MINT = 'So11111111111111111111111111111111111111112';

function pool(address, reserve = '45000', network = 'solana') {
  return {
    id: `${network}_${address}`,
    attributes: {
      address, pool_created_at: LAUNCH, reserve_in_usd: reserve,
      transactions: { h24: { buys: 26, sells: 14 } }, volume_usd: { h24: '40000' },
    },
    relationships: {
      base_token: { data: { id: `solana_${BASE_MINT}` } },
      quote_token: { data: { id: `solana_${QUOTE_MINT}` } },
      dex: { data: { id: 'pumpswap' } },
    },
  };
}

function fixture(t, { path = ':memory:', expose = ['alice', 'bob'] } = {}) {
  const state = {
    timestamp: '2026-12-01T12:00:00.000Z',
    discovered: [pool(POOL_A), pool(POOL_B), pool(POOL_C)],
    refreshed: [], observedAt: null, calls: [],
  };
  const store = new PoolWatchStore(path, { now: () => new Date(state.timestamp) });
  t.after(() => store.close());
  const clients = Object.fromEntries(expose.map((owner) => [owner, {
    poolWatch: store.forOwner(owner),
    async get(path, query, { toolId } = {}) {
      state.calls.push({ path, query, toolId });
      const rows = path === '/onchain/pools/megafilter' ? state.discovered : state.refreshed;
      return {
        data: { data: rows },
        meta: { provider: 'coingecko', requestId: `req-${state.calls.length}`, fetchedAt: state.observedAt ?? state.timestamp },
      };
    },
  }]));
  return { state, store, ...clients };
}

test('pool watch quotes one attempt, survival quotes zero, and unsupported inputs fail before execution', async () => {
  assert.equal(watch.maxProviderCalls, 1);
  assert.equal(survival.maxProviderCalls, 0);
  assert.throws(() => watch.prepare({ action: 'refresh' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watch.prepare({ action: 'refresh', watchId: 'f'.repeat(64), dexId: 'pumpswap' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watch.prepare({ watchId: 'f'.repeat(64) }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => survival.prepare({ watchId: 'f'.repeat(64), minimumReserveUsd: '2' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(watch.prepare({})({ get: () => assert.fail('Upstream must be untouched.') }), { code: 'POOL_WATCH_NOT_CONFIGURED' });
});

test('discovery ranks launchpad survival with the same capability and provider-call limit as execution', () => {
  const { results } = discoverTools('Solana launchpad survival by pool reserve and cohort', 'solana');
  assert.equal(results[0].toolId, survival.id);
  assert.equal(results[0].requiredCapability, 'poolWatch');
  assert.deepEqual(results[0].sourceProviders, ['coingecko']);
  assert.equal(results[0].maxProviderCalls, 0);
  const related = results.find((entry) => entry.toolId === watch.id);
  assert.equal(related.requiredCapability, 'poolWatch');
  assert.equal(related.maxProviderCalls, 1);
});

test('pool watch deduplicates discoveries across retries and isolates customer histories', async (t) => {
  const { alice, bob, state } = fixture(t);
  const first = await watch.prepare({ dexId: 'pumpswap' })(alice);
  const same = await watch.prepare({ maxAgeHours: 24, dexId: 'pumpswap' })(alice);
  assert.equal(first.status, 'complete');
  assert.equal(same.data.watchId, first.data.watchId);
  assert.equal(first.data.changes.length, 3);
  assert.deepEqual(same.data.changes, []);
  assert.equal(same.data.trackedPoolCount, 3);
  assert.equal(state.calls.length, 2);
  const { watchId } = first.data;
  await assert.rejects(survival.prepare({ watchId })(bob), { code: 'POOL_WATCH_NOT_FOUND' });
  await assert.rejects(watch.prepare({ action: 'refresh', watchId })(bob), { code: 'POOL_WATCH_NOT_FOUND' });
  assert.equal((await watch.prepare({ action: 'refresh', watchId })(alice)).status, 'no_data');
  assert.equal((await survival.prepare({ watchId })(alice)).data.checkpoints[0].notYetDue, 3);
  assert.equal(state.calls.length, 2);
  const bobFirst = await watch.prepare({ dexId: 'pumpswap' })(bob);
  assert.equal(bobFirst.data.watchId, watchId);
  assert.equal(bobFirst.data.changes.length, 3);
});

test('survival reports observed reserves and classifies unavailable, pending and immature checkpoints independently', async (t) => {
  const { alice, state } = fixture(t);
  const { data: { watchId } } = await watch.prepare({})(alice);
  state.timestamp = '2026-12-08T12:00:00.000Z';
  state.refreshed = [pool(POOL_A, '30000'), pool(POOL_B, '0'), pool(POOL_C, '40000', 'eth')];
  const refreshed = await watch.prepare({ action: 'refresh', watchId })(alice);
  assert.equal(refreshed.status, 'partial');
  assert.equal(state.calls.at(-1).path, `/onchain/networks/solana/pools/multi/${[POOL_A, POOL_B, POOL_C].join(',')}`);
  assert.equal(refreshed.data.changes.length, 2);
  assert.equal(refreshed.data.checkpoints.find(({ poolAddress }) => poolAddress === POOL_C).status, 'unavailable');
  const beforeClose = await survival.prepare({ watchId })(alice);
  const [before7, before30] = beforeClose.data.checkpoints;
  assert.deepEqual([before7.aboveThreshold, before7.belowThreshold, before7.unknown, before7.awaitingObservation, before7.reached, before7.observed], [1, 1, 0, 1, 3, 2]);
  assert.equal(before7.aboveThresholdAmongObservedPct, 50);
  assert.equal(before7.observedCoveragePct, 66.67);
  assert.equal(before7.examples.belowThreshold[0].reserveUsd, 0);
  assert.equal(before30.reached, 0);
  assert.equal(before30.observedCoveragePct, null);

  state.timestamp = '2026-12-31T12:00:00.000Z';
  state.refreshed = [pool(POOL_A, '10000'), pool(POOL_B, '100000')];
  await watch.prepare({ action: 'refresh', watchId })(alice);
  state.timestamp = '2027-01-02T12:00:00.000Z';
  const report = await survival.prepare({ watchId, minimumReserveUsd: 20_000 })(alice);
  assert.equal(report.status, 'partial');
  for (const checkpoint of report.data.checkpoints) {
    assert.deepEqual([checkpoint.aboveThreshold, checkpoint.belowThreshold, checkpoint.unknown, checkpoint.reached, checkpoint.observed], [1, 1, 1, 3, 2]);
  }
  assert.deepEqual(report.data.checkpoints.map((checkpoint) => checkpoint.examples.aboveThreshold[0].poolAddress), [POOL_A, POOL_B]);
  assert.equal((await watch.prepare({ action: 'refresh', watchId })(alice)).status, 'no_data');
  assert.equal(state.calls.length, 3);
});

test('checkpoint refresh rejects misdated and conflicting reserve observations', async (t) => {
  const { alice, state } = fixture(t);
  const { data: { watchId } } = await watch.prepare({})(alice);
  state.timestamp = '2026-12-08T12:00:00.000Z';
  state.observedAt = '2026-12-07T23:00:00.000Z';
  state.refreshed = [pool(POOL_A), pool(POOL_B, '1000'), pool(POOL_B, '1001')];
  const result = await watch.prepare({ action: 'refresh', watchId })(alice);
  assert.equal(result.status, 'no_data');
  assert.deepEqual(result.data.checkpoints.map(({ status }) => status), ['outside_checkpoint_window', 'unavailable', 'unavailable']);
  assert.equal(result.data.changes.length, 0);
  assert.equal((await survival.prepare({ watchId })(alice)).data.checkpoints[0].awaitingObservation, 3);
});

test('refresh uses one bounded batch and prioritizes later pools over a failed repeat', async (t) => {
  const { alice, state } = fixture(t);
  const addresses = [...'123456789ABCDEFGHJKLM'].map((suffix) => `${'A'.repeat(31)}${suffix}`);
  let watchId;
  for (let index = 0; index < addresses.length; index += 5) {
    state.discovered = addresses.slice(index, index + 5).map((address) => pool(address));
    const discovery = await watch.prepare({})(alice);
    watchId = discovery.data.watchId;
  }
  state.timestamp = '2026-12-08T12:00:00.000Z';
  const first = await watch.prepare({ action: 'refresh', watchId })(alice);
  assert.equal(first.data.plan.due, 21);
  assert.equal(first.data.plan.attemptedCheckpoints, 20);
  assert.equal(first.data.plan.deferred, 1);
  const firstBatch = state.calls.at(-1).path.split('/').at(-1).split(',');
  assert.equal(firstBatch.length, 20);
  const remaining = addresses.find((address) => !firstBatch.includes(address));
  state.refreshed = [pool(remaining)];
  const next = await watch.prepare({ action: 'refresh', watchId })(alice);
  assert.equal(next.data.changes[0].poolAddress, remaining);
  assert.equal(state.calls.at(-1).path.split('/').at(-1).split(',')[0], remaining);
});

test('pool discovery and checkpoint observations persist in SQLite across reopens', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-watch-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'pools.db');
  const { alice, state } = fixture(t, { path });
  const { data: { watchId } } = await watch.prepare({})(alice);
  state.timestamp = '2026-12-08T12:00:00.000Z';
  state.refreshed = [pool(POOL_A), pool(POOL_B), pool(POOL_C)];
  await watch.prepare({ action: 'refresh', watchId })(alice);
  const reopened = new PoolWatchStore(path, { now: () => new Date(state.timestamp) });
  try {
    const client = { poolWatch: reopened.forOwner('alice'), get: () => assert.fail('No provider calls needed.') };
    const report = await survival.prepare({ watchId })(client);
    assert.equal(report.data.checkpoints[0].observed, 3);
    assert.equal((await watch.prepare({ action: 'refresh', watchId })(client)).status, 'no_data');
  } finally {
    reopened.close();
  }
});

test('prepaid watch attempts are metered and observed survival uses a zero-attempt quote', async (t) => {
  const { alice: upstream, state, store: poolWatchStore } = fixture(t);
  const store = new GatewayStore(':memory:');
  t.after(() => store.close());
  const alice = store.createKey({ name: 'Alice', monthlyLimit: 10 });
  const bob = store.createKey({ name: 'Bob', monthlyLimit: 10 });
  store.creditBalance(alice.id, { amountMicros: 10_000, reference: 'alice-credit' });
  store.creditBalance(bob.id, { amountMicros: 10_000, reference: 'bob-credit' });
  const access = { coingecko: { enabled: true, configured: true, name: 'CoinGecko' } };
  const gateway = createGateway({ store, client: upstream, access, poolWatchStore });
  const rateCard = parseRateCard(JSON.stringify({ version: 'test', tools: { [watch.id]: 1000, [survival.id]: 500 } }));
  const billing = createPayPerUse({ store, gateway, rateCard });
  const authorization = (key) => `Bearer ${key.token}`;

  async function execute(key, tool, args, idempotencyKey) {
    const auth = authorization(key);
    const quote = billing.quote(auth, { toolId: tool.id, arguments: args });
    const receipt = await billing.run(auth, idempotencyKey, { quoteId: quote.id, arguments: args });
    return { quote, ...receipt };
  }

  const found = await execute(alice, watch, {}, 'discover');
  assert.equal(found.run.usage.attemptedProviderCalls, 1);
  assert.equal(found.run.billing.chargedMicros, 1000);
  const { watchId } = found.run.result.data;
  assert.equal(found.run.usage.attempts[0].operation, 'cg.onchain.pool_megafilter');
  assert.deepEqual(found.run.plan, found.quote.plan);
  const args = { watchId };
  const early = await execute(alice, survival, args, 'early-survival');
  assert.equal(early.run.usage.attemptedProviderCalls, 0);
  assert.equal(early.run.billing.chargedMicros, 0);
  const foreign = await execute(bob, survival, args, 'foreign-watch');
  assert.equal(foreign.httpStatus, 404);
  assert.equal(foreign.run.billing.chargedMicros, 0);

  state.timestamp = '2026-12-08T12:00:00.000Z';
  state.refreshed = [pool(POOL_A), pool(POOL_B), pool(POOL_C)];
  const observed = await execute(alice, watch, { action: 'refresh', watchId }, 'checkpoint');
  assert.equal(observed.run.usage.attemptedProviderCalls, 1);
  assert.equal(observed.run.usage.attempts[0].operation, watch.id);
  assert.equal(observed.run.billing.chargedMicros, 1000);
  const report = await execute(alice, survival, args, 'observed-survival');
  assert.equal(report.quote.maxProviderCalls, 0);
  assert.equal(report.run.usage.attemptedProviderCalls, 0);
  assert.equal(report.run.billing.chargedMicros, 500);
  assert.equal(report.run.result.data.checkpoints[0].observed, 3);
  const direct = gateway.startRun(authorization(alice));
  assert.equal((await executeTool(survival.id, args, direct.client)).data.checkpoints[0].observed, 3);
  access.coingecko.enabled = false;
  assert.throws(() => billing.quote(authorization(alice), { toolId: survival.id, arguments: args }), { code: 'MANAGED_PROVIDER_DISABLED' });
  const hidden = billing.getRun(authorization(alice), report.run.id);
  const replayHidden = await billing.run(authorization(alice), 'observed-survival', { quoteId: report.quote.id, arguments: args });
  assert.equal(hidden.result, null);
  assert.equal(hidden.resultOmitted, true);
  assert.deepEqual(hidden.billing, report.run.billing);
  assert.equal(replayHidden.replayed, true);
  assert.deepEqual(replayHidden.run, hidden);
  const disabled = gateway.startRun(authorization(alice));
  await assert.rejects(executeTool(survival.id, args, disabled.client), { code: 'TOOL_CAPABILITY_UNAVAILABLE' });
});

test('prepaid watch binds each quote to its customer and inputs while retrying an in-flight run once', async (t) => {
  const { alice: fixtureClient, state, store: poolWatchStore } = fixture(t);
  const store = new GatewayStore(':memory:');
  t.after(() => store.close());
  const alice = store.createKey({ name: 'Alice', monthlyLimit: 10 });
  const bob = store.createKey({ name: 'Bob', monthlyLimit: 10 });
  store.creditBalance(alice.id, { amountMicros: 5000, reference: 'alice-credit' });
  store.creditBalance(bob.id, { amountMicros: 5000, reference: 'bob-credit' });
  const aliceAuth = `Bearer ${alice.token}`;
  const bobAuth = `Bearer ${bob.token}`;
  const providerStarted = Promise.withResolvers();
  const providerRelease = Promise.withResolvers();
  const upstream = {
    async get(...args) {
      providerStarted.resolve();
      await providerRelease.promise;
      return fixtureClient.get(...args);
    },
  };
  const access = { coingecko: { enabled: true, configured: true, name: 'CoinGecko' } };
  const gateway = createGateway({ store, client: upstream, access, poolWatchStore });
  const rateCard = parseRateCard(JSON.stringify({ version: 'test', tools: { [watch.id]: 1000 } }));
  const billing = createPayPerUse({ store, gateway, rateCard });
  const input = { dexId: 'pumpswap', maxAgeHours: 24 };
  const quote = billing.quote(aliceAuth, { toolId: watch.id, arguments: input });
  const request = { quoteId: quote.id, arguments: input };
  await assert.rejects(billing.run(bobAuth, 'shared-id', request), { code: 'QUOTE_NOT_FOUND' });
  await assert.rejects(billing.run(aliceAuth, 'shared-id', {
    ...request, arguments: { dexId: 'pumpswap', maxAgeHours: 48 },
  }), { code: 'QUOTE_INPUT_MISMATCH' });
  assert.deepEqual(billing.balance(aliceAuth), { currency: 'USD', availableMicros: 5000, reservedMicros: 0 });
  assert.equal(state.calls.length, 0);

  const first = billing.run(aliceAuth, 'shared-id', request);
  await providerStarted.promise;
  try {
    const retry = await billing.run(aliceAuth, 'shared-id', { ...request, arguments: { maxAgeHours: 24, dexId: 'pumpswap' } });
    assert.equal(retry.replayed, true);
    assert.equal(retry.httpStatus, 202);
    assert.equal(retry.run.status, 'running');
    await assert.rejects(billing.run(aliceAuth, 'second-id', request), { code: 'QUOTE_CONSUMED' });
  } finally {
    providerRelease.resolve();
  }
  const completed = await first;
  const replay = await billing.run(aliceAuth, 'shared-id', request);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.run, completed.run);
  assert.equal(state.calls.length, 1);
  assert.equal(completed.run.usage.attemptedProviderCalls, 1);
  assert.equal(completed.run.billing.chargedMicros, 1000);
  assert.throws(() => billing.getRun(bobAuth, completed.run.id), { code: 'RUN_NOT_FOUND' });

  state.discovered = [pool(POOL_C)];
  const bobQuote = billing.quote(bobAuth, { toolId: watch.id, arguments: input });
  const bobRun = await billing.run(bobAuth, 'shared-id', { ...request, quoteId: bobQuote.id });
  assert.equal(bobRun.replayed, false);
  assert.equal(bobRun.run.result.data.watchId, completed.run.result.data.watchId);
  assert.deepEqual(bobRun.run.result.data.changes.map(({ poolAddress }) => poolAddress), [POOL_C]);
  assert.equal(state.calls.length, 2);
  assert.deepEqual(billing.balance(aliceAuth), { currency: 'USD', availableMicros: 4000, reservedMicros: 0 });
  assert.deepEqual(billing.balance(bobAuth), { currency: 'USD', availableMicros: 4000, reservedMicros: 0 });
});

test('refresh alerts evaluate only newly recorded checkpoints against first-seen reserves', async (t) => {
  const { alice, state } = fixture(t);
  const { data: { watchId } } = await watch.prepare({})(alice);
  assert.throws(() => watch.prepare({ alerts: { minReserveUsd: 1 } }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watch.prepare({ action: 'refresh', watchId, alerts: {} }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watch.prepare({ action: 'refresh', watchId, alerts: { maxReserveDropPct: 0 } }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watch.prepare({ action: 'refresh', watchId, alerts: { minReserveUsd: 1.5 } }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => watch.prepare({ action: 'refresh', watchId, alerts: { webhook: 'https://example.com' } }), { code: 'INVALID_ARGUMENT' });

  const early = await watch.prepare({ action: 'refresh', watchId, alerts: { minReserveUsd: 20_000 } })(alice);
  assert.equal(early.status, 'no_data');
  assert.deepEqual([early.data.alerts.evaluatedCheckpoints, early.data.alerts.triggeredCount], [0, 0]);

  state.timestamp = '2026-12-08T12:00:00.000Z';
  state.refreshed = [pool(POOL_A, '30000'), pool(POOL_B, '9000'), pool(POOL_C, '50000')];
  const callsBefore = state.calls.length;
  const result = await watch.prepare({ action: 'refresh', watchId, alerts: { minReserveUsd: 20_000, maxReserveDropPct: 30 } })(alice);
  assert.equal(state.calls.length, callsBefore + 1, 'alerts add no provider calls');
  const { alerts } = result.data;
  assert.equal(alerts.evaluatedCheckpoints, 3);
  assert.deepEqual(alerts.policy, { minReserveUsd: 20_000, maxReserveDropPct: 30 });
  assert.deepEqual(alerts.triggered.map(({ kind, poolAddress, reserveDropPct }) => [kind, poolAddress, reserveDropPct]), [
    ['reserve_drop', POOL_A, 33.33],
    ['reserve_below_minimum', POOL_B, 80],
    ['reserve_drop', POOL_B, 80],
  ]);
  assert.ok(alerts.triggered.every(({ checkpointDays, firstReserveUsd }) => checkpointDays === 7 && firstReserveUsd === 45_000));

  const repeat = await watch.prepare({ action: 'refresh', watchId, alerts: { minReserveUsd: 20_000 } })(alice);
  assert.equal(repeat.data.alerts.triggeredCount, 0, 'already recorded checkpoints do not alert twice');
  const plain = await watch.prepare({ action: 'refresh', watchId })(alice);
  assert.equal(Object.hasOwn(plain.data, 'alerts'), false);
});
