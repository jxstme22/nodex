import assert from 'node:assert/strict';
import test from 'node:test';

import { MARKET_TOOLS } from '../src/tools/market.mjs';

const [batchPrices, historicalPrice, candles] = MARKET_TOOLS;
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MISSING = '11111111111111111111111111111111';
const COINGECKO_META = { provider: 'coingecko', requestId: 'example', fetchedAt: '2026-11-30T00:00:00Z' };
const POOL = 'HDdRBMyVg8BXH8Zwz3EYLhsBfssS3RDncM16xa16bypB';

function stubClient(attributes, responseMeta) {
  const calls = [];
  return {
    calls,
    async get(path, query, options) {
      calls.push({ path, query, options });
      return { meta: COINGECKO_META, data: { data: { attributes }, meta: responseMeta } };
    },
  };
}

function epoch(time) { return Date.parse(time) / 1_000; }

function candle(hour, close) {
  return [epoch(`2026-11-29T${hour}:00:00Z`), close, close, close, close, 0];
}

test('batch retains Solana input order and observations while deduplicating upstream mints', async () => {
  const client = stubClient({
    token_prices: { [SOL]: '0.00023', [USDC]: '0' },
    h24_volume_usd: { [SOL]: '0' },
    h24_price_change_percentage: { [SOL]: '-10.5' },
    market_cap_usd: { [SOL]: null },
    total_reserve_in_usd: { [SOL]: '0x10' },
    last_trade_timestamp: { [SOL]: '1795996800' },
  });

  const run = batchPrices.prepare({ tokenAddresses: [SOL, MISSING, USDC, SOL] });
  assert.equal(client.calls.length, 0);
  const result = await run(client);
  const { data, meta } = result;
  assert.equal(data.status, 'partial');
  assert.deepEqual(data.results.map((row) => row.tokenAddress), [SOL, MISSING, USDC, SOL]);
  assert.deepEqual(data.results.map((row) => row.reason), [null, 'source_omitted', 'invalid_price', null]);
  assert.deepEqual(data.results.map((row) => row.priceUsd), [0.00023, null, null, 0.00023]);
  assert.equal(data.results[0].volume24hUsd, 0);
  assert.equal(data.results[0].priceChange24hPct, -10.5);
  assert.equal(data.results[0].marketCapUsd, null);
  assert.equal(data.results[0].liquidityUsd, null);
  assert.equal(data.results[0].lastTradeAt, '2026-11-30T00:00:00.000Z');
  assert.equal(data.results[1].lastTradeAt, null);
  assert.equal(meta.requestId, 'example');
  assert.equal(data.attribution.url, 'https://www.coingecko.com/en/api/');
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].path, `/onchain/simple/networks/solana/token_price/${SOL},${MISSING},${USDC}`);
  assert.equal(client.calls[0].options.toolId, batchPrices.id);
});

test('batch returns no data for valid missing mints and rejects invalid input before calling providers', async () => {
  const client = stubClient({ token_prices: {} });
  const { data } = await batchPrices.prepare({ tokenAddresses: [MISSING] })(client);
  assert.equal(data.status, 'no_data');
  assert.equal(data.results[0].reason, 'source_omitted');
  for (const tokenAddresses of [[], [SOL, 'not-a-mint'], Array(51).fill(SOL), SOL]) {
    assert.throws(() => batchPrices.prepare({ tokenAddresses }), { status: 400 });
  }
  assert.equal(client.calls.length, 1);
});

test('historical price uses the latest fully closed candle even if provider includes future trades', async () => {
  const client = stubClient({ ohlcv_list: [candle('12', 999), candle('10', 80), candle('11', 81)] }, {
    base: { address: SOL }, quote: { address: USDC },
  });
  const timestamp = '2026-11-29T19:30:00+07:00';
  const result = await historicalPrice.prepare({ tokenAddress: SOL, timestamp })(client);
  const { data } = result;
  assert.equal(data.status, 'complete');
  assert.equal(data.priceUsd, 81);
  assert.equal(data.requestedAt, '2026-11-29T12:30:00.000Z');
  assert.equal(data.observedAt, '2026-11-29T12:00:00.000Z');
  assert.equal(data.lagSeconds, 1800);
  assert.equal(data.scope.kind, 'most_liquid_pool');
  assert.equal(data.scope.quoteTokenAddress, USDC);
  assert.deepEqual(client.calls[0], {
    path: `/onchain/networks/solana/tokens/${SOL}/ohlcv/hour`,
    query: { aggregate: 1, before_timestamp: epoch(timestamp) - 1, limit: 2, currency: 'usd', include_empty_intervals: false },
    options: { toolId: historicalPrice.id },
  });
});

test('historical price accepts the exact close boundary and enforces a zero-second lag limit', async () => {
  const client = stubClient({ ohlcv_list: [candle('12', 999), candle('11', 81)] });
  const exact = await historicalPrice.prepare({ tokenAddress: SOL, timestamp: '2026-11-29T12:00:00Z', maxLagSeconds: 0 })(client);
  assert.equal(exact.data.priceUsd, 81);
  assert.equal(exact.data.lagSeconds, 0);

  const stale = await historicalPrice.prepare({ tokenAddress: SOL, timestamp: '2026-11-29T12:00:00.001Z', maxLagSeconds: 0 })(client);
  assert.equal(stale.data.status, 'no_data');
  assert.equal(stale.data.reason, 'max_lag_exceeded');
  assert.equal(stale.data.priceUsd, null);
  assert.equal(stale.data.candle, null);
  assert.equal(stale.data.lagSeconds, 0.001);
});

test('pinned pool candles are ascending, closed, bounded, and page back without duplicates', async () => {
  const client = stubClient({ ohlcv_list: [candle('12', 999), candle('11', 81), candle('10', 80), candle('10', 80), candle('09', 79)] });
  const run = candles.prepare({ poolAddress: POOL, before: '2026-11-29T12:30:00Z', limit: 2 });
  const { data } = await run(client);
  assert.equal(data.scope.kind, 'pinned_pool_base_token');
  assert.equal(data.scope.poolAddress, POOL);
  assert.deepEqual(data.candles.map((row) => row.close), [80, 81]);
  assert.equal(data.candles[0].volume, 0);
  assert.equal(data.nextBefore, '2026-11-29T10:00:00.000Z');
  assert.equal(client.calls[0].query.limit, 3);
  assert.equal(client.calls[0].query.token, 'base');
  assert.equal(client.calls[0].options.toolId, candles.id);
  assert.equal(client.calls[0].path, `/onchain/networks/solana/pools/${POOL}/ohlcv/hour`);
});

test('candles distinguish empty data from malformed upstream and reject invalid dates and bounds', async () => {
  const before = '2026-11-29T12:00:00Z';
  const run = candles.prepare({ tokenAddress: SOL, before });
  const { data } = await run(stubClient({ ohlcv_list: [candle('12', 99)] }));
  assert.equal(data.status, 'no_data');
  assert.equal(data.nextBefore, null);
  await assert.rejects(run(stubClient({ ohlcv_list: [[0, 1, 1, 1, 1, 0]] })), { code: 'COINGECKO_INVALID_RESPONSE' });
  await assert.rejects(run(stubClient({})), { code: 'COINGECKO_INVALID_RESPONSE' });
  for (const input of [
    { tokenAddress: SOL, poolAddress: POOL }, { limit: 10 },
    { tokenAddress: SOL, before: '2026-02-30T12:00:00Z' }, { tokenAddress: SOL, before: '2026-11-29' },
    { tokenAddress: SOL, limit: 0 }, { tokenAddress: SOL, limit: 501 }, { tokenAddress: SOL, limit: '8' },
    { tokenAddress: SOL, interval: 'constructor' }, { tokenAddress: SOL, period: '1s' },
  ]) {
    assert.throws(() => candles.prepare(input), { status: 400 });
  }
});
