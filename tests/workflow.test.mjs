import test from 'node:test';
import assert from 'node:assert/strict';
import { runTokenDueDiligence } from '../src/workflows/token-due-diligence.mjs';

const tokenAddress = 'So11111111111111111111111111111111111111112';

function fakeClient({ failPools = false, poolData, priceAddress = tokenAddress } = {}) {
  return {
    async get(path, query) {
      const meta = { provider: 'coingecko', requestId: 'test-request', fetchedAt: '2026-12-05T00:00:00.000Z', sourceUrl: `https://pro-api.coingecko.com/api/v3${path}`, latencyMs: 1, upstreamStatus: 200 };
      if (path.endsWith('/info')) {
        return { meta, data: { data: { attributes: {
          address: tokenAddress, name: 'Wrapped SOL', symbol: 'SOL', decimals: 9,
          gt_verified: true, gt_score: 90, mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'unknown',
          holders: { count: 1000, distribution_percentage: { top_10: '25.5', '11_20': '10', '21_40': '20', rest: '44.5' } },
        } } } };
      }
      if (path.includes('/tokens/') && path.endsWith('/pools')) {
        if (failPools) throw Object.assign(new Error('fixture upstream failure'), { code: 'FIXTURE_ERROR' });
        if (poolData !== undefined) return { meta, data: { data: poolData } };
        return { meta, data: { data: [{ id: 'solana_pool1', attributes: { name: 'SOL / USDC', address: 'pool1', reserve_in_usd: '500000', volume_usd: { h24: '250000' }, price_change_percentage: { h24: '2.5' }, transactions: { h24: { buys: 120, sells: 90 } } }, relationships: { dex: { data: { id: 'raydium' } } } }], included: [{ id: 'raydium', attributes: { name: 'Raydium' } }] } };
      }
      if (path.includes('/token_price/')) {
        return { meta, data: { data: { attributes: {
          token_prices: { [priceAddress]: '210' },
          ...(query.include_market_cap && { market_cap_usd: { [priceAddress]: '1000000000' } }),
          ...(query.include_24hr_vol && { h24_volume_usd: { [priceAddress]: '30000000' } }),
          ...(query.include_24hr_price_change && { h24_price_change_percentage: { [priceAddress]: '1.2' } }),
          ...(query.include_total_reserve_in_usd && { total_reserve_in_usd: { [priceAddress]: '7000000' } }),
        } } } };
      }
      throw new Error(`Unexpected path ${path}`);
    },
  };
}

test('token due diligence composes CoinGecko data and includes evidence', async () => {
  const result = await runTokenDueDiligence({ tokenAddress }, fakeClient());
  assert.equal(result.status, 'complete');
  assert.equal(result.token.symbol, 'SOL');
  assert.deepEqual(result.market, {
    priceUsd: 210,
    marketCapUsd: 1_000_000_000,
    volume24hUsd: 30_000_000,
    priceChange24hPct: 1.2,
    totalPoolReserveUsd: 7_000_000,
  });
  assert.equal(result.holders.concentration.top10Pct, 25.5);
  assert.equal(result.topPools[0].dex, 'Raydium');
  assert.equal(result.coverage.length, 3);
  assert.ok(result.coverage.every((entry) => entry.upstreamStatus === 200 && entry.latencyMs === 1));
  assert.ok(result.observations.some((item) => item.includes('top 10 holder group')));
});

test('token due diligence distinguishes empty sources from provider failures', async () => {
  const result = await runTokenDueDiligence({ tokenAddress }, fakeClient({
    poolData: [],
    priceAddress: tokenAddress.toLowerCase(),
  }));
  assert.equal(result.status, 'partial');
  assert.equal(result.market.priceUsd, null);
  assert.deepEqual(result.topPools, []);
  assert.deepEqual(result.coverage.map(({ status }) => status), ['success', 'unavailable', 'unavailable']);
  assert.equal(result.coverage[2].upstreamStatus, 200);
});

test('token due diligence matches checksummed EVM input against lowercase price keys', async () => {
  const evmAddress = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
  const result = await runTokenDueDiligence({ network: 'eth', tokenAddress: evmAddress }, fakeClient({ priceAddress: evmAddress.toLowerCase() }));
  assert.equal(result.status, 'complete');
  assert.equal(result.token.address, evmAddress);
  assert.equal(result.market.priceUsd, 210);
});

test('token due diligence flags malformed pool records and keeps other sources', async () => {
  const result = await runTokenDueDiligence({ tokenAddress }, fakeClient({ poolData: [null] }));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.topPools, []);
  assert.equal(result.coverage[1].error, 'COINGECKO_INVALID_RESPONSE');
  assert.equal(result.coverage[1].status, 'failed');
});

test('token due diligence reports partial data instead of fabricating missing pools', async () => {
  const result = await runTokenDueDiligence({ tokenAddress }, fakeClient({ failPools: true }));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.topPools, []);
  assert.equal(result.coverage.find((item) => item.toolId === 'cg.onchain.token_pools').status, 'failed');
});
