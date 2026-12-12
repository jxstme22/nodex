import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/errors.mjs';
import { ACTIVITY_TOOLS } from '../src/tools/activity.mjs';

const POOL = 'G9YxfMcZQiW7EmsU1Asxuomcm5iQrBDKpbozuTM2iwne';
const TOKEN = 'Dfh5DzRgSvvCFDoYc2ciTkMrbDfRKybA4SoFbPmApump';
const WALLET = '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP';
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIGNATURE = 'ya1EoX4PYj6vh3h5iVnqpXrs1K4tB2u1xsYngpGFw4HNGqfbKaoVvEwPpg3UsYy3rt7KJLYc3bPxWaVnd';

function tool(id) {
  return ACTIVITY_TOOLS.find((entry) => entry.id === `cn.solana.${id}`);
}

function fixture(results) {
  const calls = [];
  return {
    calls,
    client: {
      async get(path, query, context) {
        calls.push({ path, query, context });
        const route = results.find(([prefix]) => path.includes(prefix));
        if (!route) assert.fail(`Unexpected provider request ${path}`);
        const response = route[1];
        if (response instanceof Error) throw response;
        return {
          data: response,
          meta: {
            provider: 'coingecko', requestId: `call-${calls.length}`,
            fetchedAt: '2026-12-06T00:00:00Z', sourceUrl: `https://pro-api.coingecko.com/api/v3${path}`,
            latencyMs: 5, upstreamStatus: 200,
          },
        };
      },
    },
  };
}

function event(kind, volume, id = kind) {
  return {
    id, attributes: {
      block_timestamp: '2026-12-05T23:01:10Z', kind, volume_in_usd: volume,
      tx_hash: SIGNATURE, from_token_address: SOL, to_token_address: USDC,
      base_token_address: SOL, quote_token_address: USDC,
    },
  };
}

test('pool activity combines two metered pages with distinct samples and provenance', async () => {
  const { client, calls } = fixture([
    ['/trades', { data: [event('buy', '125.3'), event('sell', null), event('buy', '99', 'extra')], meta: { next_cursor: 'next' } }],
    ['/liquidity_events', { data: [event('remove', '700')], meta: { next_cursor: null } }],
  ]);
  const definition = tool('pool_activity');
  const result = await definition.prepare({ poolAddress: POOL, limit: 2, tradePeriod: '7d' })(client);
  assert.equal(calls.length, definition.maxProviderCalls);
  assert.deepEqual(calls[0].query, { trading_period: '7d', token: 'base', per_page: 2 });
  assert.ok(calls.every(({ context }) => context.toolId === definition.id));
  assert.equal(result.status, 'complete');
  assert.equal(result.data.trades.hasMore, true);
  assert.equal(result.data.trades.entries.length, 2);
  assert.equal(result.data.trades.entries[1].volumeUsd, null);
  assert.equal(result.data.trades.entries[0].transactionUrl, `https://explorer.solana.com/tx/${SIGNATURE}`);
  assert.equal(result.data.liquidity.hasMore, false);
  assert.equal(result.data.liquidity.entries[0].kind, 'remove');
  assert.equal(result.data.summary.trades.observedVolumeUsd, 125.3);
  assert.equal(result.data.summary.trades.pricedCount, 1);
  assert.equal(result.data.summary.liquidity.countsByKind.remove, 1);
  assert.deepEqual(result.data.coverage.map(({ source, status }) => [source, status]), [
    ['trades', 'success'], ['liquidity_events', 'success'],
  ]);
  assert.ok(result.data.coverage.every(({ sourceUrl }) => sourceUrl.startsWith('https://pro-api.coingecko.com/')));
});

test('pool activity preserves successful trades when liquidity is rejected and permits trades only', async () => {
  const { client, calls } = fixture([
    ['/trades', { data: [], meta: { next_cursor: null } }],
    ['/liquidity_events', new AppError('CoinGecko returned HTTP 400.', { status: 400, code: 'COINGECKO_REQUEST_FAILED' })],
  ]);
  const definition = tool('pool_activity');
  const partial = await definition.prepare({ poolAddress: POOL })(client);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.data.trades.entries, []);
  assert.equal(partial.data.liquidity, null);
  assert.equal(partial.data.coverage[1].error, 'COINGECKO_REQUEST_FAILED');
  const single = await definition.prepare({ poolAddress: POOL, includeLiquidity: false })(client);
  assert.equal(single.status, 'no_data');
  assert.equal(single.data.liquidityRequested, false);
  assert.equal(calls.length, 3);
});

test('holder snapshot keeps exact amount and optional historical counts distinct', async () => {
  const { client, calls } = fixture([
    ['/top_holders', { data: { attributes: { last_updated_at: '2026-12-05T12:00:00Z', holders: [
      { rank: 1, address: WALLET, label: 'Program wallet', amount: '9007199254740993.001', percentage: '12.4', value: '541.33' },
      { rank: 2, address: USDC, amount: '789', percentage: '2.5' },
    ] } } }],
    ['/holders_chart', { data: { attributes: { token_holders_list: [
      ['2026-12-05T00:00:00Z', 1244], ['2026-12-04T00:00:00Z', 1210],
    ] } } }],
  ]);
  const definition = tool('holder_snapshot');
  const response = await definition.prepare({ tokenAddress: TOKEN, limit: 40, historyDays: 7 })(client);
  assert.equal(response.status, 'complete');
  assert.equal(response.data.snapshot.entries[0].amount, '9007199254740993.001');
  assert.equal(response.data.listedHolderPercentage, 14.9);
  assert.equal(response.data.snapshot.entries[1].valueUsd, null);
  assert.deepEqual(response.data.history.entries.map(({ count }) => count), [1210, 1244]);
  assert.deepEqual(calls.map(({ query }) => query), [{ holders: 40 }, { days: 7 }]);
  assert.ok(calls.every(({ context }) => context.toolId === definition.id));
});

test('wallet snapshot preserves full balances, null prices and scoped total provenance', async () => {
  const { client, calls } = fixture([
    ['/balances', { data: { attributes: {
      wallet_address: WALLET, total_value_usd: '125', total_holdings: 5,
      networks: [{ network: 'solana', last_updated_at: '2026-12-05T23:00:00Z' }],
      balances: [
        { network: 'solana', address: SOL, balance_raw: '9007199254740993123456789', balance: null, decimals: 9, price_usd: '5', value_usd: '25' },
        { network: 'solana', address: TOKEN, balance_raw: '1', balance: '0.00001', decimals: 5, price_usd: null, value_usd: null },
      ],
    } } }],
  ]);
  const definition = tool('wallet_snapshot');
  const response = await definition.prepare({ walletAddress: WALLET, limit: 2 })(client);
  assert.equal(response.status, 'complete');
  assert.equal(response.data.holdings[0].balance, '9007199254740993.123456789');
  assert.equal(response.data.holdings[0].allocationPercentage, 20);
  assert.equal(response.data.holdings[1].priceUsd, null);
  assert.equal(response.data.holdings[1].allocationPercentage, null);
  assert.equal(response.data.hasMore, true);
  assert.equal(response.data.totalHoldings, 5);
  assert.equal(response.data.observedAt, '2026-12-05T23:00:00.000Z');
  assert.deepEqual(calls.map(({ query }) => query), [{ networks: 'solana', per_page: 2, page: 1, sort: 'value_usd_desc' }]);
});

test('tokenized asset comparison batches exact Solana mint variants and preserves price omissions', async () => {
  const { client, calls } = fixture([
    ['/rwas/asset', {
      id: 'asset', name: 'Example RWA', asset_type: 'stock', tokens: [
        { id: 'variant-1', platforms: { solana: SOL }, issuer_details: { name: 'Issuer A' } },
        { id: 'variant-2', platforms: { solana: TOKEN }, issuer_details: { name: 'Issuer B' } },
        { id: 'outside', platforms: { ethereum: '0x1' } },
      ],
    }],
    ['/token_price/', { data: { attributes: { token_prices: { [SOL]: '151.03' }, last_trade_timestamp: { [SOL]: '1796515300' } } } }],
  ]);
  const definition = tool('tokenized_asset_compare');
  const response = await definition.prepare({ assetId: 'asset' })(client);
  assert.equal(response.status, 'complete');
  assert.equal(response.data.totalVariants, 2);
  assert.deepEqual(response.data.variants.map(({ issuer, priceUsd }) => [issuer, priceUsd]), [
    ['Issuer A', '151.03'], ['Issuer B', null],
  ]);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].path.endsWith(`${SOL},${TOKEN}`));
  assert.ok(calls.every(({ context }) => context.toolId === definition.id));
});

test('all source failures preserve managed errors and invalid arguments are rejected synchronously', async () => {
  const definition = tool('pool_activity');
  assert.throws(() => definition.prepare({ poolAddress: POOL, limit: 51 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => definition.prepare({ poolAddress: 'invalid' }), { code: 'INVALID_TOKEN_ADDRESS' });
  assert.throws(() => tool('holder_snapshot').prepare({ tokenAddress: TOKEN, historyDays: 365 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool('wallet_snapshot').prepare({ walletAddress: WALLET, network: 'eth' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool('tokenized_asset_compare').prepare({ assetId: '../../../asset' }), { code: 'INVALID_ARGUMENT' });
  const failure = new AppError('CoinGecko access is disabled.', { status: 403, code: 'MANAGED_PROVIDER_DISABLED' });
  const { client } = fixture([['/pools/', failure]]);
  await assert.rejects(definition.prepare({ poolAddress: POOL })(client), (error) => {
    assert.equal(error.code, 'MANAGED_PROVIDER_DISABLED');
    assert.equal(error.status, 403);
    assert.equal(error.details.coverage.length, 2);
    return true;
  });
});

test('valid empty holdings, holder rows and Solana variants yield matching no-data statuses', async () => {
  const wallet = fixture([['/balances', { data: { attributes: { wallet_address: WALLET, total_holdings: 0, balances: [], networks: [] } } }]]);
  const holders = fixture([['/top_holders', { data: { attributes: { holders: [] } } }]]);
  const assets = fixture([['/rwas/asset', { id: 'asset', tokens: [{ id: 'outside', platforms: { ethereum: '0x1' } }] }]]);
  const results = await Promise.all([
    tool('wallet_snapshot').prepare({ walletAddress: WALLET })(wallet.client),
    tool('holder_snapshot').prepare({ tokenAddress: TOKEN })(holders.client),
    tool('tokenized_asset_compare').prepare({ assetId: 'asset' })(assets.client),
  ]);
  assert.ok(results.every((result) => result.status === 'no_data' && result.data.status === 'no_data'));
  assert.equal(assets.calls.length, 1);
});
