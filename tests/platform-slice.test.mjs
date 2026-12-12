import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { PLATFORM_SLICE_TOOLS } from '../src/tools/platform-slice.mjs';

const [tool] = PLATFORM_SLICE_TOOLS;
const quoteMint = 'So11111111111111111111111111111111111111112';
const baseMint = '8J69rbLTzWWgUJziFY8jeu5tDwEPBwUz4pKBMr5rpump';
const fetchedAt = '2026-12-06T00:00:00Z';

function pool(address, { dexId = 'raydium', volume = '21000', quote = quoteMint } = {}) {
  return {
    id: `solana_${address}`,
    attributes: {
      address,
      pool_created_at: '2026-12-05T23:00:00Z',
      reserve_in_usd: '40000',
      transactions: { h24: { buys: 20, sells: 30 } },
      volume_usd: { h24: volume },
    },
    relationships: {
      dex: { data: { id: dexId } },
      base_token: { data: { id: `solana_${baseMint}` } },
      quote_token: { data: { id: `solana_${quote}` } },
    },
  };
}

function fixture(records, { unavailable = false } = {}) {
  const calls = [];
  return {
    calls,
    async get(path, query, { toolId }) {
      calls.push({ path, query, toolId });
      if (unavailable) throw new AppError('Provider unavailable.', { code: 'MANAGED_PROVIDER_DISABLED', status: 403 });
      return {
        data: toolId === 'cg.onchain.pool_megafilter' ? { data: records } : { data: { attributes: {
          address: baseMint,
          mint_authority: 'no',
          freeze_authority: 'no',
          holders: { distribution_percentage: { top_10: '20' } },
        } } },
        meta: { provider: 'coingecko', fetchedAt, upstreamStatus: 200, requestId: 'fixture-id' },
      };
    },
  };
}

test('new pool screen validates before quoting and estimates its bounded call count', () => {
  assert.equal(tool.estimateProviderCalls({}), 1);
  assert.equal(tool.estimateProviderCalls({ enrich: true, limit: 2 }), 3);
  assert.equal(tool.estimateProviderCalls({ enrich: true }), tool.maxProviderCalls);
  assert.throws(() => tool.prepare({ dexId: 'raydium,pumpswap' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ minVolume24hUsd: -1 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ quoteMint: 'SOL' }), { code: 'INVALID_TOKEN_ADDRESS' });
  assert.throws(() => tool.prepare({ limit: 6 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ passthrough: true }), { code: 'INVALID_ARGUMENT' });
});

test('new pool screen applies upstream and local filters with one call by default', async () => {
  const matching = pool('A'.repeat(32));
  const client = fixture([matching, pool('B'.repeat(32), { dexId: 'orca' }), pool('C'.repeat(32), { volume: '10' }), pool('D'.repeat(32), { quote: baseMint })]);
  const result = await tool.prepare({ dexId: 'raydium', quoteMint, minVolume24hUsd: 20_000 })(client);
  assert.equal(result.status, 'complete');
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].query.dexes, 'raydium');
  assert.equal(client.calls[0].query.quote_token_addresses, quoteMint);
  assert.equal(client.calls[0].query.h24_volume_usd_min, 20_000);
  assert.equal(result.data.scannedPoolCount, 4);
  assert.deepEqual(result.data.candidates.map(({ address }) => address), [matching.attributes.address]);
  assert.equal(result.data.candidates[0].securitySignals, undefined);
  assert.equal(result.data.coverage[0].provider, 'coingecko');
});

test('new pool screen enriches each selected base mint once and preserves unavailable coverage', async () => {
  const client = fixture([pool('A'.repeat(32)), pool('B'.repeat(32))]);
  const result = await tool.prepare({ enrich: true, limit: 2 })(client);
  assert.equal(result.status, 'complete');
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[1].toolId, 'cg.onchain.token_info');
  assert.ok(result.data.candidates.every(({ securitySignals }) => securitySignals.top10HolderPct === 20));

  const unavailable = await tool.prepare({})(fixture([], { unavailable: true }));
  assert.equal(unavailable.status, 'failed');
  assert.equal(unavailable.data.scannedPoolCount, null);
  assert.equal(unavailable.data.coverage[0].error, 'MANAGED_PROVIDER_DISABLED');
});

test('new pool screen returns an empty outcome when a completed sample has no matches', async () => {
  const result = await tool.prepare({ dexId: 'raydium' })(fixture([pool('A'.repeat(32), { dexId: 'orca' })]));
  assert.equal(result.status, 'empty');
  assert.equal(result.data.status, 'empty');
  assert.equal(result.data.scannedPoolCount, 1);
  assert.deepEqual(result.data.candidates, []);
  assert.equal(result.data.coverage[0].status, 'success');
});

test('new pool screen reports incomplete coverage if the source omits a requested filter field', async () => {
  const result = await tool.prepare({ minVolume24hUsd: 5 })(fixture([pool('A'.repeat(32), { volume: null })]));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.data.candidates, []);
  assert.match(result.data.caveats.at(-1), /lacked data for a requested filter/);
});
