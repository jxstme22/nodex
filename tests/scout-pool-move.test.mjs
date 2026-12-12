import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { SCOUT_POOL_MOVE_TOOLS } from '../src/tools/scout-pool-move.mjs';

const [tool] = SCOUT_POOL_MOVE_TOOLS;
const BEFORE = '2026-12-05T12:37:00Z';
const SCOUT_FETCHED_AT = '2026-12-05T13:00:00Z';
const BASE = 'So11111111111111111111111111111111111111112';
const QUOTE = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FIRST = 'A'.repeat(32);
const SECOND = 'B'.repeat(32);
const THIRD = 'C'.repeat(32);
const SIGNATURE = '3'.repeat(86);
const MEGAFILTER = '/onchain/pools/megafilter';

function pool(address, { transactions = 22, createdAt = '2026-12-05T09:00:00Z', base = BASE, quote = QUOTE } = {}) {
  return {
    id: `solana_${address}`,
    attributes: {
      address, pool_created_at: createdAt, reserve_in_usd: '60000', volume_usd: { h24: '28000' },
      transactions: { h24: { buys: transactions, sells: 10 } },
    },
    relationships: {
      base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } },
      dex: { data: { id: 'pumpswap' } },
    },
  };
}

function sources({ candidates = [pool(SECOND)], briefPool, scoutError, briefError } = {}) {
  const calls = [];
  return {
    calls,
    async get(path, query, { toolId }) {
      calls.push({ path, query, toolId });
      const meta = { provider: 'coingecko', fetchedAt: SCOUT_FETCHED_AT, requestId: `call:${calls.length}` };
      if (path === MEGAFILTER) {
        if (scoutError) throw scoutError;
        return { data: { data: candidates }, meta };
      }
      const [, address, resource] = /\/pools\/([^/]+)\/?(.*)$/.exec(path);
      if (briefError) throw briefError;
      const addresses = briefPool?.relationships;
      const candleBase = addresses?.base_token.data.id.slice('solana_'.length) ?? BASE;
      const candleQuote = addresses?.quote_token.data.id.slice('solana_'.length) ?? QUOTE;
      const trade = { id: 'trade-a', attributes: {
        kind: 'buy', block_timestamp: '2026-12-05T11:55:00Z', block_number: 200, tx_hash: SIGNATURE,
        from_token_address: candleQuote, to_token_address: candleBase, volume_in_usd: '40',
      } };
      switch (resource) {
        case '': return { data: { data: briefPool ?? pool(address) }, meta };
        case 'ohlcv/hour': return { data: {
          data: { attributes: { ohlcv_list: [[Date.parse('2026-12-05T11:00:00Z') / 1000, 1, 2, 1, 2, 40]] } },
          meta: { base: { address: candleBase }, quote: { address: candleQuote } },
        }, meta };
        case 'trades/range': return { data: { data: [trade], meta: { next_cursor: null } }, meta };
        case 'liquidity_events': return { data: { data: [], meta: { next_cursor: null } }, meta };
        default: throw new Error('Unexpected provider operation.');
      }
    },
    solana: {
      async getSignatureStatuses(signatures, { toolId }) {
        calls.push({ path: 'getSignatureStatuses', signatures, toolId });
        return {
          data: { contextSlot: 210, statuses: signatures.map((signature) => ({ signature, slot: 200, confirmationStatus: 'finalized', outcome: 'succeeded' })) },
          meta: { provider: 'solana', fetchedAt: SCOUT_FETCHED_AT, requestId: `call:${calls.length}` },
        };
      },
    },
  };
}

test('scout brief selects one ranked eligible pool and uses one metered pipeline', async () => {
  const client = sources({ candidates: [pool(THIRD), pool(FIRST, { transactions: 110, createdAt: '2026-12-05T12:01:00Z' }), pool(SECOND, { transactions: 80 })] });
  const result = await tool.prepare({ before: BEFORE, lookbackHours: 1, dexId: 'pumpswap', minVolume24hUsd: 20_000 })(client);
  assert.equal(result.status, 'complete');
  assert.equal(result.data.selection.selected.rank, 2);
  assert.equal(result.data.selection.selected.candidate.address, SECOND);
  assert.deepEqual(result.data.scout.candidates.map(({ address }) => address), [FIRST, SECOND, THIRD]);
  assert.equal(result.data.brief.pool.poolAddress, SECOND);
  assert.equal(result.data.brief.window.endExclusive, '2026-12-05T12:00:00.000Z');
  assert.equal(result.data.poolPairMatch, 'match');
  assert.equal(result.data.coverage[0].requestId, 'call:1');
  assert.equal(result.data.attribution.url, 'https://www.coingecko.com/en/api/');
  assert.equal(client.calls.length, 4);
  assert.equal(client.calls[0].query.dexes, 'pumpswap');
  assert.equal(client.calls[0].query.h24_volume_usd_min, 20_000);
  assert.ok(client.calls.slice(1).every(({ path }) => path.includes(SECOND)));
});

test('scout brief can use both optional sources within its six-call quote', async () => {
  const args = { before: BEFORE, lookbackHours: 1, includeLiquidity: true, confirmTransactions: true };
  const client = sources();
  const result = await tool.prepare(args)(client);
  assert.equal(result.status, 'complete');
  assert.equal(tool.estimateProviderCalls({}), 4);
  assert.equal(tool.estimateProviderCalls({ includeLiquidity: true }), 5);
  assert.equal(tool.estimateProviderCalls(args), 6);
  assert.equal(client.calls.length, 6);
  assert.equal(result.data.brief.transactionStatuses.statuses[0].signature, SIGNATURE);
  assert.deepEqual(tool.providerRequirements({}), { mode: 'all', providers: ['coingecko'] });
  assert.deepEqual(tool.providerRequirements(args), { mode: 'all', providers: ['coingecko', 'solana'] });
});

test('scout brief makes no follow-up for empty or ineligible results and preserves provider errors', async () => {
  const noCandidates = sources({ candidates: [pool(FIRST, { quote: BASE })] });
  const empty = await tool.prepare({ before: BEFORE })(noCandidates);
  assert.equal(empty.status, 'no_data');
  assert.equal(empty.data.briefReason, 'no_eligible_candidate');
  assert.equal(noCandidates.calls.length, 1);

  const outage = new AppError('Provider unavailable.', { code: 'COINGECKO_TIMEOUT', status: 502 });
  const failed = await tool.prepare({ before: BEFORE })(sources({ scoutError: outage }));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.data.briefReason, 'scout_failed');
  assert.equal(failed.data.coverage[0].error, 'COINGECKO_TIMEOUT');

  const failedBrief = await tool.prepare({ before: BEFORE })(sources({ briefError: outage }));
  assert.equal(failedBrief.status, 'failed');
  assert.equal(failedBrief.data.scout.status, 'complete');
  assert.equal(failedBrief.data.briefError.code, 'COINGECKO_TIMEOUT');
  assert.equal(failedBrief.data.coverage[1].status, 'failed');
});

test('scout brief flags disagreement when the brief observes different pool mints', async () => {
  const client = sources({ briefPool: pool(SECOND, { base: QUOTE, quote: BASE }) });
  const result = await tool.prepare({ before: BEFORE, lookbackHours: 1 })(client);
  assert.equal(result.status, 'partial');
  assert.equal(result.data.poolPairMatch, 'disagree');
  assert.equal(result.data.selection.selected.candidate.baseToken.address, BASE);
  assert.equal(result.data.brief.pool.baseTokenAddress, QUOTE);
});

test('scout brief defaults the cutoff to run start and checks input bounds before quoting', async () => {
  const client = sources({ candidates: [] });
  const earliest = Date.now();
  const result = await tool.prepare({})(client);
  const cutoff = Date.parse(result.data.selection.requestedBefore);
  assert.ok(cutoff >= earliest && cutoff <= Date.now());
  assert.equal(Date.parse(result.data.selection.briefWindowEnd) % 3_600_000, 0);
  assert.throws(() => tool.estimateProviderCalls({ lookbackHours: 0 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.estimateProviderCalls({ before: '1970-01-01T01:00:00Z' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.estimateProviderCalls({ minLiquidityUsd: '5' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ enrich: true }), { code: 'INVALID_ARGUMENT' });
});
