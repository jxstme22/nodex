import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { SolanaClient } from '../src/solana-client.mjs';
import { POOL_MOVE_TOOLS } from '../src/tools/pool-move.mjs';

const [tool] = POOL_MOVE_TOOLS;
const POOL = 'G9YxfMcZQiW7EmsU1Asxuomcm5iQrBDKpbozuTM2iwne';
const BASE = 'So11111111111111111111111111111111111111112';
const QUOTE = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIGNATURE = '3'.repeat(86);
const OTHER_SIGNATURE = '4'.repeat(86);
const PATH = `/onchain/networks/solana/pools/${POOL}`;
const INPUT = { poolAddress: POOL, before: '2026-12-05T12:37:00Z', lookbackHours: 2 };
const END = '2026-12-05T12:00:00.000Z';
const START = '2026-12-05T10:00:00.000Z';

function atHour(hour) {
  return Date.parse(`2026-12-05T${hour}:00:00Z`) / 1000;
}

function pool(dex = 'pumpswap') {
  return {
    data: {
      id: `solana_${POOL}`, attributes: { address: POOL, name: 'SOL / USDC', reserve_in_usd: '12450.5' },
      relationships: {
        base_token: { data: { id: `solana_${BASE}` } }, quote_token: { data: { id: `solana_${QUOTE}` } },
        dex: { data: { id: dex } },
      },
    },
  };
}

function candles(rows = [
  [atHour('12'), 10, 10, 10, 10, 1],
  [atHour('11'), 2.1, 2.4, 2.1, 2.4, 250],
  [atHour('10'), 2, 2.1, 2, 2.1, 100],
]) {
  return { data: { attributes: { ohlcv_list: rows } }, meta: { base: { address: BASE }, quote: { address: QUOTE } } };
}

function trade(id, observedAt, { signature = SIGNATURE, kind = 'buy', anomaly = false } = {}) {
  const [from, to] = kind === 'buy' ? [QUOTE, BASE] : [BASE, QUOTE];
  return { id, attributes: {
    kind, block_timestamp: observedAt, tx_hash: signature, block_number: 11, volume_in_usd: '45',
    from_token_address: from, to_token_address: to, from_token_amount: '10', to_token_amount: '20', is_anomalous: anomaly,
  } };
}

function liquidity(id, observedAt, signature) {
  return { id, attributes: {
    kind: 'remove', block_timestamp: observedAt, tx_hash: signature, block_number: 12, volume_in_usd: '90',
    base_token_address: BASE, quote_token_address: QUOTE, base_token_amount: '4', quote_token_amount: '3',
  } };
}

function fixture({ poolBody = pool(), candleBody = candles(), trades = {
  data: [trade('end', END), trade('inside', '2026-12-05T10:53:00Z', { anomaly: true })],
  meta: { next_cursor: null },
}, liquidityEvents = {
  data: [liquidity('today', '2026-12-05T11:37:00Z', OTHER_SIGNATURE)], meta: { next_cursor: null },
}, signatures } = {}) {
  const calls = [];
  const responseByPath = new Map([
    [PATH, poolBody], [`${PATH}/ohlcv/hour`, candleBody], [`${PATH}/trades/range`, trades], [`${PATH}/liquidity_events`, liquidityEvents],
  ]);
  return {
    calls,
    get: async (path, query, options) => {
      calls.push([path, query, options]);
      assert.ok(responseByPath.has(path), path);
      const data = responseByPath.get(path);
      if (data instanceof Error) throw data;
      return { data, meta: { fetchedAt: END, requestId: `fixture:${path}`, sourceUrl: `https://example.test${path}` } };
    },
    solana: {
      getSignatureStatuses: async (requested, options) => {
        calls.push(['getSignatureStatuses', requested, options]);
        if (signatures instanceof Error) throw signatures;
        const statuses = signatures ?? requested.map((signature, index) => ({ signature, slot: 20 + index, confirmationStatus: 'finalized', outcome: 'succeeded' }));
        return { data: { contextSlot: 50, statuses }, meta: { requestId: 'fixture:rpc', fetchedAt: END } };
      },
    },
  };
}

test('pool move pins one closed window, meters each provider and preserves source identities', async () => {
  const client = fixture();
  const args = { ...INPUT, includeLiquidity: true, confirmTransactions: true };
  const result = await tool.prepare(args)(client);
  assert.equal(result.status, 'complete');
  assert.equal(tool.estimateProviderCalls(INPUT), 3);
  assert.equal(tool.estimateProviderCalls({ ...INPUT, confirmTransactions: true }), 4);
  assert.equal(tool.estimateProviderCalls(args), 5);
  assert.deepEqual(tool.providerRequirements(INPUT), { mode: 'all', providers: ['coingecko'] });
  assert.deepEqual(tool.providerRequirements(args), { mode: 'all', providers: ['coingecko', 'solana'] });
  assert.equal(client.calls.length, 5);
  assert.ok(client.calls.every((call) => call[2].toolId === tool.id));
  assert.equal(result.data.window.startInclusive, START);
  assert.equal(result.data.window.endExclusive, END);
  assert.equal(result.data.pool.reserveFetchedAt, END);
  const candleQuery = client.calls.find(([path]) => path.endsWith('/ohlcv/hour'))[1];
  assert.equal(candleQuery.before_timestamp, Date.parse(END) / 1000 - 1);
  assert.equal(candleQuery.token, 'base');
  const tradeQuery = client.calls.find(([path]) => path.endsWith('/trades/range'))[1];
  assert.deepEqual(tradeQuery, { from: START.slice(0, 16), to: END.slice(0, 16), per_page: 50, token: 'base', include_anomalous: true });
  assert.equal(result.data.candles.entries.length, 2);
  assert.equal(result.data.candles.startPriceUsd, 2);
  assert.equal(result.data.candles.endPriceUsd, 2.4);
  assert.ok(Math.abs(result.data.candles.changePct - 20) < 1e-9);
  assert.equal(result.data.candles.observedCandleVolume, 350);
  assert.equal(result.data.trades.reportedAnomalousCount, 1);
  assert.deepEqual(result.data.trades.entries.map((entry) => entry.id), ['inside']);
  assert.equal(result.data.liquidity.sample.countsByKind.remove, 1);
  assert.deepEqual(client.calls.at(-1)[1], [OTHER_SIGNATURE, SIGNATURE]);
  assert.equal(result.data.transactionStatuses.statuses[0].confirmationStatus, 'finalized');
  assert.ok(result.data.coverage.every(({ requestId }) => requestId));
});

test('pool move reports sparse anchors, a paginated trade sample, and unsupported liquidity separately', async () => {
  const client = fixture({
    poolBody: pool('raydium'), candleBody: candles([[atHour('11'), 2.1, 2.4, 2.1, 2.4, 250]]),
    trades: { data: [trade('page-1', '2026-12-05T11:05:00Z')], meta: { next_cursor: 'next-page' } },
  });
  const result = await tool.prepare({ ...INPUT, includeLiquidity: true })(client);
  assert.equal(result.status, 'partial');
  assert.equal(result.data.candles.changePct, null);
  assert.equal(result.data.candles.startPriceUsd, null);
  assert.equal(result.data.candles.endPriceUsd, 2.4);
  assert.equal(result.data.trades.pageCoverage, 'additional_pages');
  assert.equal(result.data.liquidity, null);
  assert.equal(result.data.coverage[3].reason, 'unsupported_or_unknown_dex');
  assert.equal(client.calls.length, 3);
});

test('pool move distinguishes empty data, source outage and mismatched candles', async () => {
  const client = fixture({ poolBody: new AppError('Missing pool.', { code: 'COINGECKO_NOT_FOUND', status: 404 }) });
  const empty = await tool.prepare(INPUT)(client);
  assert.equal(empty.status, 'no_data');
  assert.equal(client.calls.length, 1);
  const outage = new AppError('CoinGecko timed out.', { code: 'COINGECKO_TIMEOUT', status: 502 });
  await assert.rejects(tool.prepare(INPUT)(fixture({ poolBody: outage })), { code: 'COINGECKO_TIMEOUT' });

  const incorrectPair = candles();
  incorrectPair.meta.base.address = QUOTE;
  const partial = await tool.prepare({ ...INPUT, confirmTransactions: true })(fixture({ candleBody: incorrectPair, signatures: outage }));
  assert.equal(partial.status, 'partial');
  assert.equal(partial.data.candles, null);
  assert.equal(partial.data.coverage[1].reason, 'COINGECKO_INVALID_RESPONSE');
  assert.equal(partial.data.coverage[4].status, 'failed');
});

test('pool move refuses invalid time, bounds and source options before contacting providers', () => {
  assert.throws(() => tool.prepare({ ...INPUT, before: '2026-12-05' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ ...INPUT, lookbackHours: 25 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ ...INPUT, confirmTransactions: 'true' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ ...INPUT, trading_period: '1d' }), { code: 'INVALID_ARGUMENT' });
});

test('signature status batch reads history and preserves unknown and finalized outcomes', async () => {
  let request;
  const client = new SolanaClient({
    rpcUrl: 'https://rpc.example.test?token=private-provider-token',
    fetchImpl: async (_url, { body }) => {
      request = JSON.parse(body);
      return Response.json({ jsonrpc: '2.0', id: request.id, result: {
        context: { slot: 123 }, value: [{ slot: 101, confirmationStatus: 'finalized', err: { InstructionError: [0, 'Custom'] } }, null],
      } });
    },
  });
  const result = await client.getSignatureStatuses([SIGNATURE, OTHER_SIGNATURE]);
  assert.equal(request.method, 'getSignatureStatuses');
  assert.deepEqual(request.params, [[SIGNATURE, OTHER_SIGNATURE], { searchTransactionHistory: true }]);
  assert.deepEqual(result.data, { contextSlot: 123, statuses: [
    { signature: SIGNATURE, slot: 101, confirmationStatus: 'finalized', outcome: 'failed' },
    { signature: OTHER_SIGNATURE, slot: null, confirmationStatus: 'unknown', outcome: 'unknown' },
  ] });
  assert.ok(!JSON.stringify(result).includes('private-provider-token'));
});
