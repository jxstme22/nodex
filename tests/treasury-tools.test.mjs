import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { TREASURY_TOOLS } from '../src/tools/treasury.mjs';

const [treasury] = TREASURY_TOOLS;
const ENTITY = 'example-entity';

function transaction(date, fields = {}) {
  return {
    date: Date.parse(`${date}T00:00:00Z`), coin_id: 'solana', type: 'buy',
    source_url: 'https://example.com/disclosures/statement.pdf',
    holding_net_change: 2, holding_balance: 45, average_entry_value_usd: 98.2,
    ...fields,
  };
}

function fixture({ transactions, holdings }) {
  const calls = [];
  return {
    calls,
    client: {
      async get(path, query, options) {
        calls.push({ path, query, options });
        const response = path.endsWith('/transaction_history') ? transactions : holdings;
        if (response instanceof AppError) throw response;
        return {
          data: response,
          meta: {
            requestId: String(calls.length), fetchedAt: '2026-12-06T00:00:00.000Z',
            sourceUrl: `https://pro-api.coingecko.com/api/v3${path}`, upstreamStatus: 200,
          },
        };
      },
    },
  };
}

test('treasury changes date filter uses UTC and keeps current holdings separate from transaction values', async () => {
  const { client, calls } = fixture({
    transactions: { transactions: [
      transaction('2026-12-01'),
      transaction('2026-11-27', { type: 'sell', holding_net_change: -5, source_url: 'javascript:alert(1)' }),
      transaction('2026-11-20'),
    ] },
    holdings: {
      id: ENTITY, name: 'Example Entity', total_treasury_value_usd: 1100,
      holdings: [{ coin_id: 'solana', amount: 45, current_value_usd: 980, holding_amount_change: { '7d': -3 } }, { coin_id: 'bitcoin', amount: 1 }],
    },
  });
  const result = await treasury.prepare({ entityId: ENTITY, coinId: 'solana', fromDate: '2026-11-27', toDate: '2026-12-01', limit: 3 })(client);
  assert.equal(result.status, 'complete');
  assert.equal(result.data.history.hasMore, null);
  assert.equal(result.data.history.rangeMayBeIncomplete, false);
  assert.equal(result.data.history.observedPage.oldestTransactionDate, '2026-11-20');
  assert.deepEqual(result.data.history.entries.map(({ transactionDate, holdingNetChange, sourceDocumentUrl }) => [
    transactionDate, holdingNetChange, sourceDocumentUrl,
  ]), [
    ['2026-12-01', 2, 'https://example.com/disclosures/statement.pdf'], ['2026-11-27', -5, null],
  ]);
  assert.equal(result.data.holdings.entityTotalValueUsd, 1100);
  assert.equal(result.data.holdings.totalMatchingHoldings, 1);
  assert.equal(result.data.holdings.entries[0].holdingAmountChange['7d'], -3);
  assert.equal(result.data.holdings.entries[0].holdingAmountChange['30d'], null);
  assert.deepEqual(result.data.coverage.map(({ source, status }) => [source, status]), [['transactions', 'success'], ['holdings', 'success']]);
  assert.deepEqual(calls[0].query, { page: 1, order: 'date_desc', per_page: 3, coin_ids: 'solana' });
  assert.ok(calls.every(({ options }) => options.toolId === treasury.id));
});

test('transactions-only run exposes bounded older-range uncertainty without loading holdings', async () => {
  const { client, calls } = fixture({ transactions: { transactions: [transaction('2026-12-01')] } });
  const input = { entityId: ENTITY, toDate: '2026-11-01', limit: 1, includeHoldings: false };
  const result = await treasury.prepare(input)(client);
  assert.equal(treasury.estimateProviderCalls(input), 1);
  assert.equal(result.status, 'no_data');
  assert.equal(result.data.status, 'no_data');
  assert.equal(calls.length, 1);
  assert.equal(result.data.holdingsRequested, false);
  assert.equal(result.data.holdings, null);
  assert.deepEqual(result.data.history.entries, []);
  assert.equal(result.data.history.rangeMayBeIncomplete, true);
});

test('treasury changes reports source failures and rejects an entirely malformed result', async () => {
  const { client } = fixture({
    transactions: { transactions: [{ date: 0, coin_id: 'solana', type: 'buy' }] },
    holdings: { id: ENTITY, holdings: [] },
  });
  const result = await treasury.prepare({ entityId: ENTITY })(client);
  assert.equal(result.status, 'partial');
  assert.equal(result.data.history, null);
  assert.equal(result.data.coverage[0].error, 'COINGECKO_INVALID_RESPONSE');
  assert.equal(result.meta.requestId, result.data.coverage[1].requestId);
  const failure = new AppError('Metered provider is not available.', { status: 503, code: 'MANAGED_PROVIDER_UNAVAILABLE' });
  const blocked = fixture({ transactions: failure, holdings: failure });
  await assert.rejects(treasury.prepare({ entityId: ENTITY })(blocked.client), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.details.coverage.length, 2);
    return true;
  });
});

test('treasury validates date bounds, path slugs and request cap synchronously', () => {
  for (const invalid of [
    { entityId: '../entities' }, { entityId: ENTITY, coinId: 'solana,bitcoin' },
    { entityId: ENTITY, fromDate: '2026-02-30' },
    { entityId: ENTITY, fromDate: '2026-01-03', toDate: '2026-01-01' },
    { entityId: ENTITY, limit: 51 }, { entityId: ENTITY, includeHoldings: 'false' },
  ]) assert.throws(() => treasury.prepare(invalid), { code: 'INVALID_ARGUMENT' });
});
