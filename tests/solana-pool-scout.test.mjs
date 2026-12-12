import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/errors.mjs';
import { runSolanaPoolScout } from '../src/workflows/solana-pool-scout.mjs';

const FETCHED_AT = '2026-12-05T12:00:00.000Z';
const BASE_MINT = '8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump';
const QUOTE_MINT = 'So11111111111111111111111111111111111111112';
const POOL_A = 'A'.repeat(32);
const POOL_B = 'B'.repeat(32);
const POOL_C = 'C'.repeat(32);
const POOL_D = 'D'.repeat(32);
const POOL_E = 'E'.repeat(32);

function pool(address, {
  age = '2026-12-05T08:00:00.000Z',
  reserve = '50000',
  transactions = { buys: 80, sells: 20 },
  network = 'solana',
} = {}) {
  return {
    id: `${network}_${address}`,
    attributes: {
      address,
      name: 'WOJAK / SOL',
      pool_created_at: age,
      reserve_in_usd: reserve,
      volume_usd: { h24: '23456.78' },
      transactions: { h24: transactions },
    },
    relationships: {
      network: { data: { id: network } },
      base_token: { data: { id: `solana_${BASE_MINT}` } },
      quote_token: { data: { id: `solana_${QUOTE_MINT}` } },
      dex: { data: { id: 'raydium' } },
    },
  };
}

function fakeClient(poolRows, { poolError, tokenError } = {}) {
  const requests = [];
  return {
    requests,
    async get(path, query) {
      requests.push({ path, query });
      const meta = {
        provider: 'coingecko',
        requestId: `fixture-${requests.length}`,
        fetchedAt: FETCHED_AT,
        sourceUrl: `https://pro-api.coingecko.com/api/v3${path}`,
        latencyMs: 3,
        upstreamStatus: 200,
      };
      if (path === '/onchain/pools/megafilter') {
        if (poolError) throw poolError;
        return {
          meta,
          data: {
            data: poolRows,
            included: [
              { id: `solana_${BASE_MINT}`, attributes: { symbol: 'WOJAK' } },
              { id: `solana_${QUOTE_MINT}`, attributes: { symbol: 'SOL' } },
              { id: 'raydium', attributes: { name: 'Raydium' } },
            ],
          },
        };
      }
      assert.equal(path, `/onchain/networks/solana/tokens/${BASE_MINT}/info`);
      if (tokenError) throw tokenError;
      return { meta, data: { data: { attributes: {
        address: BASE_MINT,
        mint_authority: 'yes',
        freeze_authority: 'no',
        holders: { distribution_percentage: { top_10: '24.5' } },
      } } } };
    },
  };
}

test('scout filters the CoinGecko page, ranks by 24h transactions and enriches distinct base mints once', async () => {
  const client = fakeClient([
    pool(POOL_A, { transactions: { buys: 30, sells: 20 } }),
    pool(POOL_B),
    pool(POOL_B, { transactions: { buys: 4, sells: 2 } }),
    pool(POOL_C, { reserve: '110', transactions: { buys: 100, sells: 100 } }),
    pool(POOL_D, { age: '2026-12-04T11:00:00.000Z' }),
  ]);
  const report = await runSolanaPoolScout({ limit: 2 }, client);

  assert.deepEqual(client.requests[0], {
    path: '/onchain/pools/megafilter',
    query: {
      networks: 'solana',
      pool_created_hour_max: 24,
      reserve_in_usd_min: 25_000,
      page: 1,
      sort: 'h24_tx_count_desc',
      include: 'base_token,quote_token,dex',
    },
  });
  assert.equal(client.requests.length, 2);
  assert.equal(report.status, 'complete');
  assert.equal(report.scannedPoolCount, 5);
  assert.deepEqual(report.candidates.map(({ address }) => address), [POOL_B, POOL_A]);
  const [first] = report.candidates;
  assert.equal(first.transactions24h, 100);
  assert.equal(first.volume24hUsd, 23456.78);
  assert.equal(first.liquidityUsd, 50_000);
  assert.equal(first.ageHours, 4);
  assert.equal(first.dex, 'Raydium');
  assert.equal(first.baseToken.address, BASE_MINT);
  assert.equal(first.baseToken.symbol, 'WOJAK');
  assert.deepEqual(first.securitySignals, { mintAuthority: 'yes', freezeAuthority: 'no', top10HolderPct: 24.5 });
  assert.deepEqual(first.sourceIds, report.coverage.map(({ id }) => id));
  assert.equal(report.coverage[0].requestId, 'fixture-1');
});

test('scout leaves security and activity unknown when sources have insufficient data', async () => {
  const client = fakeClient([
    pool(POOL_A, { transactions: { buys: 0 } }),
    pool(POOL_E, { network: 'base' }),
  ], { tokenError: new AppError('CoinGecko rejected the request.', { code: 'COINGECKO_AUTH_ERROR' }) });
  const report = await runSolanaPoolScout({}, client);

  assert.equal(report.status, 'partial');
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].transactions24h, null);
  assert.deepEqual(report.candidates[0].securitySignals, { mintAuthority: null, freezeAuthority: null, top10HolderPct: null });
  assert.equal(report.coverage[1].status, 'failed');
  assert.equal(report.coverage[1].error, 'COINGECKO_AUTH_ERROR');
  assert.ok(report.candidates[0].observations.some((observation) => observation.includes('unavailable')));
});

test('scout distinguishes an empty CoinGecko page from missing data', async () => {
  const empty = await runSolanaPoolScout({}, fakeClient([]));
  assert.equal(empty.status, 'complete');
  assert.equal(empty.scannedPoolCount, 0);
  assert.deepEqual(empty.candidates, []);

  const missing = await runSolanaPoolScout({}, fakeClient(null));
  assert.equal(missing.status, 'failed');
  assert.equal(missing.scannedPoolCount, null);
  assert.equal(missing.coverage[0].error, 'COINGECKO_SOURCE_DATA_MISSING');
});

test('scout rejects invalid policy before calling CoinGecko', async () => {
  const client = fakeClient([]);
  await assert.rejects(runSolanaPoolScout({ maxAgeHours: 169 }, client), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(runSolanaPoolScout({ minLiquidityUsd: '25000' }, client), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(runSolanaPoolScout({ limit: 6 }, client), { code: 'INVALID_ARGUMENT' });
  assert.equal(client.requests.length, 0);
});
