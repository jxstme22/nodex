import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/errors.mjs';
import { EXPANSION_TOOLS } from '../src/tools/expansion.mjs';

const NOW = Date.parse('2026-12-06T14:30:00Z');
const POOL = 'G9YxfMcZQiW7EmsU1Asxuomcm5iQrBDKpbozuTM2iwne';
const OTHER_POOL = 'Dfh5DzRgSvvCFDoYc2ciTkMrbDfRKybA4SoFbPmApump';
const WALLET = '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP';
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGkZwyTDt1v';
const SIG = 'ya1EoX4PYj6vh3h5iVnqpXrs1K4tB2u1xsYngpGFw4HNGqfbKaoVvEwPpg3UsYy3rt7KJLYc3bPxWaVnd';
const [walletEvents, assetVenues, walletFills, treasuryExposure, marketRotation] = EXPANSION_TOOLS;
const eventAt = '2026-12-06T10:20:00Z';

function fixture(responses) {
  const calls = [];
  return {
    calls,
    client: { async get(path, query, context) {
      calls.push({ path, query, context });
      assert.ok(Object.hasOwn(responses, path), `Unexpected CoinGecko request ${path}.`);
      const value = responses[path];
      if (value instanceof Error) throw value;
      const data = typeof value === 'function' ? value(query) : value;
      return { data, meta: { requestId: `provider-${calls.length}`, fetchedAt: new Date(NOW).toISOString() } };
    } },
  };
}

function balance(mint, coinId, extra = {}) {
  return { network: 'solana', address: mint, coingecko_coin_id: coinId, balance_raw: '25000', decimals: 4, value_usd: '62.50', ...extra };
}

function wallet(balances) {
  return { data: { attributes: { wallet_address: WALLET, total_holdings: balances.length, total_value_usd: '100',
    networks: [{ network: 'solana', last_updated_at: '2026-12-06T14:21:00Z' }], balances } } };
}

function candle(start, value) {
  return [Date.parse(start) / 1000, value, value, value, value, 24];
}

function chart(candles) {
  return { data: { attributes: { ohlcv_list: candles } } };
}

const rateLimited = new AppError('CoinGecko rate limit reached.', { code: 'COINGECKO_RATE_LIMITED', status: 429 });

test('wallet event uses exact coin IDs, one insight page per shared ID, closed candles and current holding marks', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { client, calls } = fixture({
    [`/onchain/wallets/${WALLET}/balances`]: wallet([balance(SOL, 'solana'), balance(USDC, 'solana')]),
    [`/onchain/wallets/${WALLET}/pnl`]: { data: { attributes: { wallet_address: WALLET, networks: [
      { network: 'solana', realized_pnl_usd: '-12.5', unrealized_pnl_usd: '18' },
    ] } } },
    '/insights': (query) => {
      assert.equal(query.coin_id, 'solana');
      return [
        { title: 'Unrelated matching symbol', related_coin_ids: ['solana-other'], posted_at: '2026-12-06T13:00:00Z' },
        { title: 'Relevant insight', description: 'Published context', related_coin_ids: ['solana'], posted_at: eventAt },
      ];
    },
    [`/onchain/networks/solana/tokens/${SOL}/ohlcv/hour`]: (query) => {
      assert.equal(query.before_timestamp, NOW / 1000 - 1);
      return chart([
        candle('2026-12-06T09:00:00Z', 20),
        candle('2026-12-06T10:00:00Z', 75),
        candle('2026-12-06T13:00:00Z', 25),
        candle('2026-12-06T14:00:00Z', 100),
      ]);
    },
    [`/onchain/networks/solana/tokens/${USDC}/ohlcv/hour`]: chart([
      candle('2026-12-06T09:00:00Z', 1), candle('2026-12-06T13:00:00Z', 1),
    ]),
  });
  const args = { walletAddress: WALLET, holdingLimit: 2 };
  const result = await walletEvents.prepare(args)(client);
  assert.equal(result.status, 'complete');
  assert.equal(calls.length, 5);
  assert.equal(walletEvents.estimateProviderCalls(args), 6);
  assert.ok(calls.every(({ context }) => context.toolId === walletEvents.id));
  const [solana, usdc] = result.data.entries;
  assert.equal(solana.holding.mint, SOL);
  assert.equal(solana.holding.balance, '2.5');
  assert.equal(solana.insight.title, 'Relevant insight');
  assert.equal(solana.move.before.priceUsd, 20);
  assert.equal(solana.move.after.priceUsd, 25);
  assert.equal(solana.currentHoldingMarkChangeUsd, 12.5);
  assert.ok(!Object.hasOwn(solana, 'chart'));
  assert.equal(usdc.currentHoldingMarkChangeUsd, 0);
  assert.equal(result.data.walletPnl.realizedUsd, -12.5);
  assert.ok(solana.evidence.every((id) => result.data.coverage.some(({ source }) => source === id)));
});

test('wallet event separates a missing candle window from an unmatched token and stops before chart calls for unmatched tokens', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { client, calls } = fixture({
    [`/onchain/wallets/${WALLET}/balances`]: wallet([balance(SOL, 'solana'), balance(USDC, null)]),
    '/insights': [{ title: 'Relevant insight', related_coin_ids: ['solana'], posted_at: eventAt }],
    [`/onchain/networks/solana/tokens/${SOL}/ohlcv/hour`]: chart([candle('2026-12-06T08:00:00Z', 20)]),
  });
  const result = await walletEvents.prepare({ walletAddress: WALLET, holdingLimit: 2, includePnl: false })(client);
  assert.equal(result.status, 'partial');
  assert.equal(result.data.entries[0].status, 'price_window_unavailable');
  assert.equal(result.data.entries[0].currentHoldingMarkChangeUsd, null);
  assert.equal(result.data.entries[1].status, 'coin_id_unavailable');
  assert.equal(calls.length, 3);
});

test('wallet event preserves coverage for an insight outage and returns no billable result', async () => {
  const { client } = fixture({
    [`/onchain/wallets/${WALLET}/balances`]: wallet([balance(SOL, 'solana')]),
    '/insights': rateLimited,
  });
  const result = await walletEvents.prepare({ walletAddress: WALLET, includePnl: false })(client);
  assert.equal(result.status, 'no_data');
  assert.equal(result.data.entries[0].status, 'insights_unavailable');
  assert.equal(result.data.coverage[1].error, 'COINGECKO_RATE_LIMITED');
});

test('native SOL uses an explicit wrapped mint proxy and shares its candle request with wrapped SOL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { client, calls } = fixture({
    [`/onchain/wallets/${WALLET}/balances`]: wallet([
      balance('11111111111111111111111111111111', 'solana', { token_type: 'native' }), balance(SOL, 'wrapped-solana'),
    ]),
    '/insights': ({ coin_id }) => [{ title: 'Related insight', related_coin_ids: [coin_id], posted_at: eventAt }],
    [`/onchain/networks/solana/tokens/${SOL}/ohlcv/hour`]: chart([
      candle('2026-12-06T09:00:00Z', 1), candle('2026-12-06T13:00:00Z', 2),
    ]),
  });
  const { status, data } = await walletEvents.prepare({ walletAddress: WALLET, includePnl: false })(client);
  assert.equal(status, 'complete');
  const [native, wrapped] = data.entries;
  assert.equal(native.holding.mint, null);
  assert.equal(native.holding.pricingBasis, 'wrapped_sol_proxy');
  assert.equal(native.holding.pricingMint, SOL);
  assert.equal(wrapped.holding.pricingBasis, 'exact_mint');
  assert.equal(calls.filter(({ path }) => path.includes('/ohlcv/')).length, 1);
  assert.equal(data.coverage.filter(({ source }) => source.startsWith('candles:')).length, 1);
});

function pool(address, dex, base, quote, liquidity) {
  return { id: `solana_${address}`, attributes: { address, reserve_in_usd: liquidity, base_token_price_usd: '99',
    quote_token_price_usd: '3.75', volume_usd: { h24: '150' } }, relationships: {
    base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } },
    dex: { data: { id: dex } },
  } };
}

function trade(at, from, to, fromPrice, toPrice, anomalous = false) {
  return { attributes: { block_timestamp: at, from_token_address: from, to_token_address: to,
    price_from_in_usd: fromPrice, price_to_in_usd: toPrice, tx_hash: SIG, is_anomalous: anomalous } };
}

const asset = { id: 'gold', name: 'Gold', asset_type: 'commodity', tokens: [
  { id: 'gold-token', symbol: 'Gold', platforms: { solana: SOL }, issuer_details: { id: 'issuer', name: 'Issuer' } },
  { id: 'gold-other', symbol: 'Gold', platforms: { eth: '0xdeaddead' } },
] };

test('venue comparison ranks exact Solana pools by visible liquidity and selects correctly oriented fresh swaps', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { client, calls } = fixture({
    '/rwas/gold': asset,
    [`/onchain/networks/solana/tokens/${SOL}/pools`]: { data: [
      pool(OTHER_POOL, 'dex2', SOL, USDC, '60'), pool(POOL, 'dex1', USDC, SOL, '100'),
    ] },
    [`/onchain/networks/solana/pools/${POOL}/trades`]: { data: [
      trade('2026-12-06T14:21:00Z', USDC, SOL, '1', '5', true),
      trade('2026-12-06T14:20:00Z', USDC, SOL, '1', '4'),
      trade('2026-12-06T08:00:00Z', SOL, USDC, '30', '1'),
    ] },
  });
  const args = { assetId: 'gold', variantLimit: 1 };
  const { status, data } = await assetVenues.prepare(args)(client);
  assert.equal(status, 'complete');
  assert.equal(data.totalVariants, 1);
  assert.equal(calls.length, assetVenues.estimateProviderCalls(args));
  assert.ok(calls.every(({ context }) => context.toolId === assetVenues.id));
  const variant = data.variants[0];
  assert.equal(variant.issuerId, 'issuer');
  assert.equal(variant.venues[0].poolAddress, POOL);
  assert.equal(variant.venues[0].reportedPriceUsd, 3.75);
  assert.equal(variant.leadingPoolRecentTrade.priceUsd, 4);
  assert.equal(variant.leadingPoolRecentTrade.direction, 'bought_mint');
  assert.equal(variant.leadingPoolRecentTrade.transactionUrl, `https://explorer.solana.com/tx/${SIG}`);
  assert.ok(!Object.hasOwn(variant, 'premium'));
  assert.ok(variant.evidence.every((id) => data.coverage.some(({ source }) => source === id)));
});

test('venue comparison rejects wrong-mint pools and retains coverage when sampled trades are stale', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { client, calls } = fixture({
    '/rwas/gold': asset,
    [`/onchain/networks/solana/tokens/${SOL}/pools`]: { data: [
      pool(OTHER_POOL, 'dex2', USDC, WALLET, '9999'), pool(POOL, 'dex1', USDC, SOL, '100'),
    ] },
    [`/onchain/networks/solana/pools/${POOL}/trades`]: { data: [trade('2026-12-06T08:00:00Z', SOL, USDC, '30', '1')] },
  });
  const { status, data } = await assetVenues.prepare({ assetId: 'gold' })(client);
  assert.equal(status, 'partial');
  assert.equal(data.variants[0].venues.length, 1);
  assert.equal(data.variants[0].leadingPoolRecentTrade, null);
  assert.equal(data.coverage[1].status, 'partial');
  const second = await assetVenues.prepare({ assetId: 'gold', includeRecentTrade: false })(client);
  assert.equal(second.data.maxTradeAgeMinutes, null);
  assert.equal(calls.length, 5);
});

test('wallet and venue bundles reject unsupported policy before contacting the provider', () => {
  assert.throws(() => walletEvents.prepare({ walletAddress: WALLET, holdingLimit: '3' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => assetVenues.prepare({ assetId: 'gold', benchmark: 5000 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => assetVenues.prepare({ assetId: '../gold' }), { code: 'INVALID_ARGUMENT' });
});

test('wallet fill quality signs adverse execution consistently across buys and sells and reuses a pre-fill lookup', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const fillAt = '2026-12-06T14:11:00Z';
  const { client, calls } = fixture({
    [`/onchain/networks/solana/wallets/${WALLET}/trades`]: { data: [
      { id: 'buy', attributes: { ...trade(fillAt, USDC, SOL, '1', '100').attributes,
        tx_from_address: WALLET, from_token_amount: '11', to_token_amount: '1', pool_address: POOL } },
      { id: 'sell', attributes: { ...trade(fillAt, SOL, USDC, '100', '1').attributes,
        tx_from_address: WALLET, from_token_amount: '1', to_token_amount: '9', pool_address: POOL } },
      { id: 'unrelated', attributes: { ...trade(fillAt, SOL, USDC, '5', '1').attributes, tx_from_address: OTHER_POOL } },
    ], meta: { next_cursor: 'remaining' } },
    [`/onchain/networks/solana/tokens/${SOL}/ohlcv/minute`]: (query) => {
      assert.equal(query.aggregate, 5);
      return chart([candle('2026-12-06T14:10:00Z', 100), candle('2026-12-06T14:05:00Z', 10)]);
    },
  });
  const { status, data } = await walletFills.prepare({ walletAddress: WALLET, tokenAddress: SOL })(client);
  assert.equal(status, 'partial');
  assert.equal(data.fills.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(data.hasMore, true);
  for (const fill of data.fills) {
    assert.equal(fill.referenceObservedAt, '2026-12-06T14:10:00.000Z');
    assert.ok(Math.abs(fill.adverseBasisPoints - 1000) < 1e-8);
    assert.equal(fill.referenceUnitUsd, 10);
  }
});

test('public treasury exposure calculates a valued subset and visibly omits stale reference prices', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { client, calls } = fixture({
    '/public_treasury/test-co': { id: 'test-co', name: 'Example', total_treasury_value_usd: 50, holdings: [
      { coin_id: 'bitcoin', amount: 2, total_entry_value_usd: 15 }, { coin_id: 'solana', amount: 4, total_entry_value_usd: 100 },
    ] },
    '/simple/price': (query) => {
      assert.equal(query.ids, 'bitcoin,solana');
      return { bitcoin: { usd: 10, last_updated_at: NOW / 1000 - 180 }, solana: { usd: 58, last_updated_at: NOW / 1000 - 1900 } };
    },
  });
  const { status, data } = await treasuryExposure.prepare({ entityId: 'test-co' })(client);
  assert.equal(status, 'partial');
  assert.equal(data.valuedSubsetUsd, 20);
  assert.equal(data.positions[0].deltaToReportedCostUsd, 5);
  assert.equal(data.positions[0].shareOfValuedSubsetPct, 100);
  assert.equal(data.positions[1].valueUsd, null);
  assert.equal(calls.length, 2);
});

test('market rotation compares aligned snapshots and leaves unavailable category shares undefined', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { client, calls } = fixture({
    '/coins/categories': [
      { id: 'solana', name: 'Solana', market_cap: 50, market_cap_change_24h: -3, volume_24h: 5, updated_at: '2026-12-06T14:15:00Z' },
      { id: 'stablecoins', name: 'Stablecoins', market_cap: 80, market_cap_change_24h: 1, volume_24h: 8, updated_at: '2026-12-06T11:00:00Z' },
    ],
    '/global': { data: { total_volume: { usd: 100 }, updated_at: NOW / 1000 } },
  });
  const { status, data } = await marketRotation.prepare({ categoryIds: ['solana', 'stablecoins', 'missing'] })(client);
  assert.equal(status, 'partial');
  assert.equal(data.entries[0].shareOfGlobalVolumePct, 5);
  assert.equal(data.entries[0].marketCapChange24hPct, -3);
  assert.equal(data.entries[1].shareOfGlobalVolumePct, null);
  assert.equal(data.entries[2].status, 'unavailable');
  assert.equal(calls.length, 2);
});

const dailyRecap = EXPANSION_TOOLS.find(({ id }) => id === 'cn.crypto.daily_market_recap');
const recapCategories = [
  { id: 'ai', name: 'AI', market_cap: 100, market_cap_change_24h: 9.5, volume_24h: 50_000_000, updated_at: '2026-12-06T14:20:00Z' },
  { id: 'meme', name: 'Meme', market_cap: 90, market_cap_change_24h: -7, volume_24h: 80_000_000, updated_at: '2026-12-06T14:20:00Z' },
  { id: 'tiny', name: 'Tiny', market_cap: 1, market_cap_change_24h: 400, volume_24h: 900, updated_at: '2026-12-06T14:20:00Z' },
  { id: 'defi', name: 'DeFi', market_cap: 70, market_cap_change_24h: 1.25, volume_24h: '20000000', updated_at: '2026-12-06T14:20:00Z' },
  { id: 'broken', name: 'Broken', market_cap_change_24h: null, volume_24h: 90_000_000 },
];
const recapGlobal = { data: {
  updated_at: NOW / 1000, total_market_cap: { usd: 3e12 }, total_volume: { usd: 1.2e11 },
  market_cap_change_percentage_24h_usd: -1.5, market_cap_percentage: { btc: 55.1, eth: 12.3 }, active_cryptocurrencies: 17000,
} };
const recapTrending = { coins: [
  { item: { id: 'bonk', name: 'Bonk', symbol: 'BONK', market_cap_rank: 60, data: { price: 0.00002, price_change_percentage_24h: { usd: 12.5 } } } },
  { item: { id: 'BAD ID', name: 'Bad' } },
] };

test('daily recap ranks liquid categories, keeps market headline, and filters trending coins', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  assert.equal(dailyRecap.maxProviderCalls, 3);
  const { client, calls } = fixture({ '/global': recapGlobal, '/coins/categories': recapCategories, '/search/trending': recapTrending });
  const { status, data } = await dailyRecap.prepare({ categoryLimit: 2 })(client);
  assert.equal(status, 'complete');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ context }) => context.toolId === dailyRecap.id));
  assert.equal(data.recapDate, '2026-12-06');
  assert.deepEqual([data.market.marketCapUsd, data.market.marketCapChange24hPct, data.market.btcDominancePct], [3e12, -1.5, 55.1]);
  assert.equal(data.categories.eligible, 3, 'thin and malformed categories are excluded');
  assert.deepEqual(data.categories.leaders.map(({ id }) => id), ['ai', 'defi']);
  assert.deepEqual(data.categories.laggards.map(({ id }) => id), ['meme']);
  assert.deepEqual(data.trending.map(({ id, priceChange24hPct }) => [id, priceChange24hPct]), [['bonk', 12.5]]);
  assert.deepEqual(data.coverage.map(({ source, status: state }) => [source, state]), [['global', 'success'], ['categories', 'success'], ['trending', 'success']]);
});

test('daily recap skips trending on request, degrades to partial, and fails only when both core sources fail', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  assert.equal(dailyRecap.estimateProviderCalls({ includeTrending: false }), 2);
  const withoutTrending = fixture({ '/global': recapGlobal, '/coins/categories': recapCategories });
  const quiet = await dailyRecap.prepare({ includeTrending: false })(withoutTrending.client);
  assert.equal(quiet.status, 'complete');
  assert.equal(quiet.data.trending, null);
  assert.equal(withoutTrending.calls.length, 2);

  const upstream = new AppError('down', { code: 'COINGECKO_REQUEST_FAILED', status: 502 });
  const degraded = fixture({ '/global': upstream, '/coins/categories': recapCategories, '/search/trending': recapTrending });
  const partial = await dailyRecap.prepare({})(degraded.client);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.data.market, null);
  assert.equal(partial.data.categories.leaders[0].id, 'ai');

  const outage = fixture({ '/global': upstream, '/coins/categories': upstream, '/search/trending': recapTrending });
  await assert.rejects(dailyRecap.prepare({})(outage.client), { code: 'COINGECKO_REQUEST_FAILED' });

  for (const args of [{ categoryLimit: 0 }, { categoryLimit: 11 }, { includeTrending: 'yes' }, { minCategoryVolumeUsd: -1 }, { network: 'solana' }]) {
    assert.throws(() => dailyRecap.prepare(args), { code: 'INVALID_ARGUMENT' });
  }
});
