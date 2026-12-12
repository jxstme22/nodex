import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { MARKET_TOOLS } from './market.mjs';

const WALLET_EVENT = 'cn.solana.wallet_event_impact';
const ASSET_VENUES = 'cn.solana.tokenized_asset_venue_compare';
const WALLET_FILLS = 'cn.solana.wallet_fill_quality';
const TREASURY_EXPOSURE = 'cn.crypto.treasury_exposure';
const ROTATION = 'cn.crypto.market_rotation';
const DAILY_RECAP = 'cn.crypto.daily_market_recap';
const NETWORK = 'solana';
const SOLANA_PATH = '/onchain/networks/solana';
const DOCS = 'https://docs.coingecko.com/reference/';
const ATTRIBUTION = { label: 'Market data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' };
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const COIN_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const NATIVE_SOL_ADDRESS = '11111111111111111111111111111111';
const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';
const MAX_HOLDINGS = 5;
const MAX_VARIANTS = 5;
const HOUR = 3_600_000;
const prepareCandles = MARKET_TOOLS.find(({ id }) => id === 'cn.solana.candles').prepare;
const prepareHistoricalPrice = MARKET_TOOLS.find(({ id }) => id === 'cn.solana.historical_price').prepare;

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function invalidResponse() {
  return new AppError('CoinGecko returned an unexpected response for this source.', {
    code: 'COINGECKO_INVALID_RESPONSE', status: 502,
  });
}

function validateKeys(input, properties) {
  if (Object.keys(input).some((key) => !Object.hasOwn(properties, key))) {
    throw invalid('Provide only arguments listed in the tool schema.');
  }
}

function integer(value, name, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw invalid(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
}

function boolean(value, name) {
  if (typeof value !== 'boolean') throw invalid(`${name} must be a boolean.`);
}

function typedString(value, pattern) {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

function label(value, max = 200) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function numeric(value, minimum = -Infinity) {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) value = Number(value);
  return Number.isFinite(value) && value >= minimum ? value : null;
}

function price(value) {
  const candidate = numeric(value, 0);
  return candidate > 0 ? candidate : null;
}

function timestamp(value) {
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function iso(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

function rows(value) {
  if (!Array.isArray(value)) throw invalidResponse();
  return value;
}

function provenance({ fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus } = {}) {
  return { fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus };
}

async function collect(source, request, normalize) {
  const identity = { source, provider: 'coingecko' };
  let meta;
  try {
    const response = await request();
    meta = response.meta;
    const value = normalize(response.data);
    return { value, coverage: { ...identity, ...provenance(meta), status: value.invalidRows ? 'partial' : 'success' } };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const coverage = { ...identity, ...provenance(meta ?? error.details), status: 'failed', error: error.code };
    return { value: null, error, coverage };
  }
}

function fetchSource(client, toolId, source, path, query, normalize) {
  return collect(source, () => client.get(path, query, { toolId }), normalize);
}

function failSource(result) {
  const { error, coverage } = result;
  if (error) throw new AppError(error.message, {
    code: error.code, status: error.status, details: { ...error.details, coverage: [coverage] },
  });
}

function output({ sources, value, useful, incomplete = false }) {
  const coverage = sources.map(({ coverage }) => coverage);
  const status = !useful ? 'no_data' : incomplete || coverage.some((item) => item.status !== 'success') ? 'partial' : 'complete';
  return {
    status,
    data: { status, network: NETWORK, attribution: ATTRIBUTION, ...value, coverage },
    meta: { provider: 'cryptonode', fetchedAt: new Date().toISOString() },
  };
}

function amount(record) {
  const balance = typedString(record.balance, /^\d{1,100}(?:\.\d{1,255})?$/);
  const raw = typedString(record.balance_raw, /^\d{1,100}$/);
  const decimals = record.decimals;
  if (balance || !raw || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return balance;
  if (!decimals) return raw;
  const padded = raw.padStart(decimals + 1, '0');
  const fraction = padded.slice(-decimals).replace(/0+$/, '');
  return fraction ? `${padded.slice(0, -decimals)}.${fraction}` : padded.slice(0, -decimals);
}

function walletHoldings(body, walletAddress, limit) {
  const data = body?.data?.attributes;
  if (data?.wallet_address !== walletAddress) throw invalidResponse();
  const holdings = new Map();
  const ambiguous = new Set();
  const sample = rows(data.balances).slice(0, limit);
  let invalidRows = 0;
  for (const row of sample) {
    const address = row?.network === NETWORK ? typedString(row.address, ADDRESS) : null;
    if (!address) {
      invalidRows++;
      continue;
    }
    if (holdings.has(address) || ambiguous.has(address)) {
      // The wallet endpoint should return one aggregate row per mint. Treat repeats as ambiguous.
      holdings.delete(address);
      ambiguous.add(address);
      invalidRows++;
      continue;
    }
    const coinId = typedString(row.coingecko_coin_id, COIN_ID);
    const nativeSol = address === NATIVE_SOL_ADDRESS && row.token_type === 'native' && coinId === 'solana';
    if (address === NATIVE_SOL_ADDRESS && !nativeSol) {
      invalidRows++;
      continue;
    }
    holdings.set(address, {
      address, coinId, mint: nativeSol ? null : address,
      pricingMint: nativeSol ? WRAPPED_SOL_MINT : address,
      pricingBasis: nativeSol ? 'wrapped_sol_proxy' : 'exact_mint',
      name: label(row.name),
      symbol: label(row.symbol, 48),
      balance: amount(row),
      valueUsd: numeric(row.value_usd, 0),
    });
  }
  const network = Array.isArray(data.networks) ? data.networks.find((row) => row?.network === NETWORK) : null;
  return {
    holdings: [...holdings.values()],
    invalidRows,
    sampledRows: sample.length,
    totalHoldings: Number.isSafeInteger(data.total_holdings) && data.total_holdings >= 0 ? data.total_holdings : null,
    totalValueUsd: numeric(data.total_value_usd, 0),
    observedAt: iso(timestamp(network?.last_updated_at)),
  };
}

function walletPnl(body, walletAddress) {
  const data = body?.data?.attributes;
  if (data?.wallet_address !== walletAddress || !Array.isArray(data.networks)) throw invalidResponse();
  const solana = data.networks.find((row) => row?.network === NETWORK);
  return {
    scope: 'coingecko_reported_all_time',
    realizedUsd: numeric(solana?.realized_pnl_usd),
    unrealizedUsd: numeric(solana?.unrealized_pnl_usd),
  };
}

function latestInsight(payload, coinId, floor, ceiling) {
  const sample = rows(payload).slice(0, 20);
  let invalidRows = 0;
  let event = null;
  for (const row of sample) {
    const at = timestamp(row?.posted_at);
    const title = label(row?.title);
    if (at === null || title === null || !Array.isArray(row.related_coin_ids)) {
      invalidRows++;
      continue;
    }
    if (at >= floor && at <= ceiling && row.related_coin_ids.includes(coinId) && (!event || at > event.at)) {
      event = { at, title, summary: label(row.description, 650) };
    }
  }
  return { event, sampledRows: sample.length, invalidRows };
}

function observedMove(candles, eventAt, cutoff, maxLagMinutes) {
  const maxLag = maxLagMinutes * 60_000;
  const before = candles.findLast((row) => Date.parse(row.endAt) <= eventAt);
  const after = candles.findLast((row) => Date.parse(row.startAt) >= eventAt && Date.parse(row.endAt) <= cutoff);
  if (!before || !after || eventAt - Date.parse(before.endAt) > maxLag || cutoff - Date.parse(after.endAt) > maxLag) {
    return null;
  }
  const changePct = (after.close / before.close - 1) * 100;
  if (!Number.isFinite(changePct)) return null;
  return {
    before: { priceUsd: before.close, observedAt: before.endAt },
    after: { priceUsd: after.close, observedAt: after.endAt },
    changePct,
  };
}

const holdingProperties = {
  walletAddress: { type: 'string', pattern: ADDRESS.source },
  holdingLimit: { type: 'integer', minimum: 1, maximum: MAX_HOLDINGS, default: 3 },
  lookbackHours: { type: 'integer', minimum: 2, maximum: 168, default: 72 },
  maxLagMinutes: { type: 'integer', minimum: 60, maximum: 720, default: 180 },
  includePnl: { type: 'boolean', default: true },
};

function walletOptions(input) {
  validateKeys(input, holdingProperties);
  const { walletAddress, holdingLimit = 3, lookbackHours = 72, maxLagMinutes = 180, includePnl = true } = input;
  validateTokenAddress(walletAddress, NETWORK);
  integer(holdingLimit, 'holdingLimit', 1, MAX_HOLDINGS);
  integer(lookbackHours, 'lookbackHours', 2, 168);
  integer(maxLagMinutes, 'maxLagMinutes', 60, 720);
  boolean(includePnl, 'includePnl');
  return { walletAddress, holdingLimit, lookbackHours, maxLagMinutes, includePnl };
}

async function walletInsightRow(client, holding, insight, cutoff, lookbackHours, maxLagMinutes, charts) {
  const { pricingMint, coinId, balance, valueUsd } = holding;
  const evidence = ['wallet_balances'];
  if (!coinId) return { holding, evidence, status: 'coin_id_unavailable' };
  evidence.push(insight.coverage.source);
  if (insight.error) return { holding, evidence, status: 'insights_unavailable' };
  const event = insight.value.event;
  if (!event) return { holding, evidence, status: 'no_recent_insight_in_sample' };
  if (!charts.has(pricingMint)) {
    const candlesTool = prepareCandles({
      tokenAddress: pricingMint,
      interval: '1h',
      before: iso(cutoff),
      limit: lookbackHours + Math.ceil(maxLagMinutes / 60) + 3,
    });
    charts.set(pricingMint, collect(`candles:${pricingMint}`, () => candlesTool({
      get: (path, query) => client.get(path, query, { toolId: WALLET_EVENT }),
    }), (data) => data));
  }
  const chart = await charts.get(pricingMint);
  evidence.push(chart.coverage.source);
  const move = chart.value ? observedMove(chart.value.candles, event.at, cutoff, maxLagMinutes) : null;
  const amountNumber = balance === null ? null : numeric(balance, 0);
  const change = move && amountNumber !== null ? (move.after.priceUsd - move.before.priceUsd) * amountNumber : null;
  return {
    evidence,
    status: move ? 'observed' : 'price_window_unavailable',
    holding,
    insight: { coinId, postedAt: iso(event.at), title: event.title, summary: event.summary },
    move,
    currentHoldingMarkChangeUsd: Number.isFinite(change) ? change : null,
    currentHoldingValueUsd: valueUsd,
  };
}

function prepareWalletEvent(input) {
  const { walletAddress, holdingLimit, lookbackHours, maxLagMinutes, includePnl } = walletOptions(input);
  return async (client) => {
    const cutoff = Date.now();
    const floor = cutoff - lookbackHours * HOUR;
    const balances = await fetchSource(client, WALLET_EVENT, 'wallet_balances', `/onchain/wallets/${walletAddress}/balances`,
      { networks: NETWORK, per_page: holdingLimit, page: 1, sort: 'value_usd_desc' }, (body) => walletHoldings(body, walletAddress, holdingLimit));
    failSource(balances);
    const sources = [balances];
    const coins = [...new Set(balances.value.holdings.map(({ coinId }) => coinId).filter(Boolean))];
    const pnlRequest = includePnl && balances.value.holdings.length
      ? fetchSource(client, WALLET_EVENT, 'wallet_pnl', `/onchain/wallets/${walletAddress}/pnl`,
        { networks: NETWORK, per_page: 1, page: 1 }, (body) => walletPnl(body, walletAddress))
      : Promise.resolve(null);
    const insightsRequest = Promise.all(coins.map((coinId) => fetchSource(client, WALLET_EVENT, `insights:${coinId}`, '/insights',
      { coin_id: coinId, per_page: 20, page: 1 }, (body) => latestInsight(body, coinId, floor, cutoff))));
    const [pnl, insights] = await Promise.all([pnlRequest, insightsRequest]);
    if (pnl) sources.push(pnl);
    sources.push(...insights);
    const byCoin = new Map(coins.map((coinId, index) => [coinId, insights[index]]));
    const charts = new Map();
    const entries = await Promise.all(balances.value.holdings.map((holding) =>
      walletInsightRow(client, holding, byCoin.get(holding.coinId), cutoff, lookbackHours, maxLagMinutes, charts)));
    sources.push(...await Promise.all(charts.values()));
    return output({
      sources,
      value: {
        walletAddress, evaluatedAt: iso(cutoff), lookbackHours, maxLagMinutes, holdingLimit,
        sampledRows: balances.value.sampledRows,
        walletObservedAt: balances.value.observedAt,
        walletTotalHoldings: balances.value.totalHoldings,
        walletTotalValueUsd: balances.value.totalValueUsd,
        walletPnl: pnl?.value ?? null,
        entries,
        notes: [
          'Latest matching CoinGecko insight from one page per mapped coin. Price changes establish temporal association.',
          'Prices are from closed Solana token candles. The approximate mark change applies those closes to the current holding quantity.',
          'Native SOL marks use wrapped SOL as an explicitly labeled price proxy.',
          'Reported wallet PnL has an all-time scope. Event marks describe current holdings repriced at two historical observations.',
        ],
      },
      useful: entries.some(({ insight }) => insight),
      incomplete: entries.some(({ status, currentHoldingMarkChangeUsd }) => status === 'coin_id_unavailable'
        || status === 'price_window_unavailable' || (status === 'observed' && currentHoldingMarkChangeUsd === null)),
    });
  };
}

const venueProperties = {
  assetId: { type: 'string', pattern: COIN_ID.source },
  variantLimit: { type: 'integer', minimum: 1, maximum: MAX_VARIANTS, default: 3 },
  venuesPerVariant: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
  includeRecentTrade: { type: 'boolean', default: true },
  maxTradeAgeMinutes: { type: 'integer', minimum: 1, maximum: 1_440, default: 180 },
};

function venueOptions(input) {
  validateKeys(input, venueProperties);
  const { assetId, variantLimit = 3, venuesPerVariant = 3, includeRecentTrade = true, maxTradeAgeMinutes = 180 } = input;
  if (!typedString(assetId, COIN_ID)) throw invalid('Provide a valid CoinGecko assetId.');
  integer(variantLimit, 'variantLimit', 1, MAX_VARIANTS);
  integer(venuesPerVariant, 'venuesPerVariant', 1, 5);
  boolean(includeRecentTrade, 'includeRecentTrade');
  integer(maxTradeAgeMinutes, 'maxTradeAgeMinutes', 1, 1_440);
  return { assetId, variantLimit, venuesPerVariant, includeRecentTrade, maxTradeAgeMinutes };
}

function assetVariants(data, assetId) {
  if (data?.id !== assetId) throw invalidResponse();
  let invalidRows = 0;
  const variants = new Map();
  const conflicts = new Set();
  for (const token of rows(data.tokens)) {
    if (token?.platforms?.solana == null) continue;
    const mint = typedString(token.platforms.solana, ADDRESS);
    const coinId = typedString(token.id, COIN_ID);
    const issuerId = typedString(token.issuer_details?.id, COIN_ID);
    if (!mint || !coinId || conflicts.has(mint)) {
      invalidRows++;
      continue;
    }
    const current = variants.get(mint);
    if (current && (current.coinId !== coinId || current.issuerId !== issuerId)) {
      variants.delete(mint);
      conflicts.add(mint);
      invalidRows++;
      continue;
    }
    variants.set(mint, { mint, coinId, issuerId, symbol: label(token.symbol, 48), issuer: label(token.issuer_details?.name) });
  }
  return {
    name: label(data.name),
    symbol: label(data.symbol, 48),
    assetType: label(data.asset_type),
    variants: [...variants.values()],
    invalidRows,
  };
}

function relationshipMint(relationship) {
  const prefix = `${NETWORK}_`;
  const id = relationship?.data?.id;
  return typeof id === 'string' && id.startsWith(prefix) ? typedString(id.slice(prefix.length), ADDRESS) : null;
}

function venuePools(body, mint, limit) {
  const all = rows(body?.data);
  // CoinGecko's pool page has up to 20 entries. Keep a ceiling even if the provider returns more.
  const page = all.slice(0, 20);
  let invalidRows = 0;
  const venues = new Map();
  for (const row of page) {
    const attrs = row?.attributes;
    const poolAddress = typedString(attrs?.address, ADDRESS);
    const baseMint = relationshipMint(row?.relationships?.base_token);
    const quoteMint = relationshipMint(row?.relationships?.quote_token);
    const dexId = label(row?.relationships?.dex?.data?.id, 128);
    if (!poolAddress || row.id !== `${NETWORK}_${poolAddress}` || !dexId || !baseMint || !quoteMint
      || baseMint === quoteMint || (baseMint !== mint && quoteMint !== mint) || venues.has(poolAddress)) {
      invalidRows++;
      continue;
    }
    const isBase = mint === baseMint;
    venues.set(poolAddress, {
      poolAddress, dexId, counterpartMint: isBase ? quoteMint : baseMint, mintSide: isBase ? 'base' : 'quote',
      reportedPriceUsd: price(isBase ? attrs.base_token_price_usd : attrs.quote_token_price_usd),
      liquidityUsd: numeric(attrs.reserve_in_usd, 0),
      volume24hUsd: numeric(attrs.volume_usd?.h24, 0),
    });
  }
  const entries = [...venues.values()].sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1)
    || a.poolAddress.localeCompare(b.poolAddress));
  return { entries: entries.slice(0, limit), sampledRows: page.length, validVenues: venues.size, invalidRows };
}

function latestPoolTrade(body, mint, counterpartMint, cutoff, maxAgeMinutes) {
  const page = rows(body?.data).slice(0, 5);
  const floor = cutoff - maxAgeMinutes * 60_000;
  let trade = null;
  let invalidRows = 0;
  for (const row of page) {
    const attrs = row?.attributes;
    const at = timestamp(attrs?.block_timestamp);
    const fromMint = attrs?.from_token_address;
    const toMint = attrs?.to_token_address;
    const fromSide = fromMint === mint && toMint === counterpartMint;
    const toSide = toMint === mint && fromMint === counterpartMint;
    if (at === null || (!fromSide && !toSide)) {
      invalidRows++;
      continue;
    }
    const priceUsd = price(fromSide ? attrs.price_from_in_usd : attrs.price_to_in_usd);
    if (attrs.is_anomalous !== false || at < floor || at > cutoff || priceUsd === null || (trade && at <= trade.at)) continue;
    const signature = typedString(attrs.tx_hash, SIGNATURE);
    trade = { at, priceUsd, direction: fromSide ? 'sold_mint' : 'bought_mint', signature };
  }
  return {
    sampledRows: page.length,
    invalidRows,
    observation: trade ? {
      observedAt: iso(trade.at), priceUsd: trade.priceUsd, direction: trade.direction,
      signature: trade.signature,
      transactionUrl: trade.signature ? `https://explorer.solana.com/tx/${trade.signature}` : null,
    } : null,
  };
}

async function variantVenueEvidence(client, variant, options, cutoff) {
  const { mint } = variant;
  const pools = await fetchSource(client, ASSET_VENUES, `pools:${mint}`, `${SOLANA_PATH}/tokens/${mint}/pools`,
    { include: 'base_token,quote_token,dex', sort: 'h24_volume_usd_liquidity_desc', page: 1 },
    (body) => venuePools(body, mint, options.venuesPerVariant));
  const venues = pools.value?.entries ?? [];
  const lead = venues[0];
  const trades = lead && options.includeRecentTrade ? await fetchSource(client, ASSET_VENUES, `trades:${mint}:${lead.poolAddress}`,
    `${SOLANA_PATH}/pools/${lead.poolAddress}/trades`, { token: mint, per_page: 5, trading_period: '1d', include_anomalous: false },
    (body) => latestPoolTrade(body, mint, lead.counterpartMint, cutoff, options.maxTradeAgeMinutes)) : null;
  return {
    pools, trades,
    value: {
      ...variant,
      status: pools.error ? 'venue_data_unavailable' : !lead ? 'no_verified_venues_in_page' : 'observed',
      venues,
      leadingPoolAddress: lead?.poolAddress ?? null,
      leadingPoolRecentTrade: trades?.value?.observation ?? null,
      leadingPoolTradeSampleSize: trades?.value?.sampledRows ?? null,
      sampledPoolRows: pools.value?.sampledRows ?? null,
      validVenueCount: pools.value?.validVenues ?? null,
      evidence: ['rwa_identity', pools.coverage.source, ...(trades ? [trades.coverage.source] : [])],
    },
  };
}

function prepareAssetVenues(input) {
  const options = venueOptions(input);
  const { assetId, variantLimit, venuesPerVariant, includeRecentTrade, maxTradeAgeMinutes } = options;
  return async (client) => {
    const cutoff = Date.now();
    const identity = await fetchSource(client, ASSET_VENUES, 'rwa_identity', `/rwas/${assetId}`,
      { tokens: true }, (data) => assetVariants(data, assetId));
    failSource(identity);
    const { name, symbol, assetType, variants } = identity.value;
    const observed = await Promise.all(variants.slice(0, variantLimit).map((variant) => variantVenueEvidence(client, variant, options, cutoff)));
    const sources = [identity, ...observed.flatMap(({ pools, trades }) => trades ? [pools, trades] : [pools])];
    const entries = observed.map(({ value }) => value);
    return output({
      sources,
      value: {
        assetId, name, symbol, assetType, evaluatedAt: iso(cutoff), variantLimit, venuesPerVariant,
        totalVariants: variants.length, maxTradeAgeMinutes: includeRecentTrade ? maxTradeAgeMinutes : null,
        variants: entries,
        notes: [
          'Venue observations use exact Solana mint and pool addresses. Leading venues have the highest reported USD reserve in the returned pool page.',
          'Pool prices are provider snapshots. A recent trade carries its own timestamp and price for the variant mint.',
          'Issuer variants may track different units or redemption terms. Underlying benchmark and premium are unavailable in this comparison.',
        ],
      },
      useful: entries.some(({ venues }) => venues.length),
      incomplete: includeRecentTrade && entries.some(({ leadingPoolAddress, leadingPoolRecentTrade }) => leadingPoolAddress && !leadingPoolRecentTrade),
    });
  };
}

const fillProperties = {
  walletAddress: { type: 'string', pattern: ADDRESS.source },
  tokenAddress: { type: 'string', pattern: ADDRESS.source },
  limit: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
  maxReferenceAgeMinutes: { type: 'integer', minimum: 5, maximum: 180, default: 30 },
};

function fillOptions(input) {
  validateKeys(input, fillProperties);
  const { walletAddress, tokenAddress, limit = 3, maxReferenceAgeMinutes = 30 } = input;
  validateTokenAddress(walletAddress, NETWORK);
  validateTokenAddress(tokenAddress, NETWORK);
  integer(limit, 'limit', 1, 5);
  integer(maxReferenceAgeMinutes, 'maxReferenceAgeMinutes', 5, 180);
  return { walletAddress, tokenAddress, limit, maxReferenceAgeMinutes };
}

function walletTrades(body, { walletAddress, tokenAddress, limit }, cutoff) {
  const page = rows(body?.data).slice(0, limit);
  const entries = [];
  const ids = new Set();
  for (const row of page) {
    const attrs = row?.attributes;
    const id = label(row?.id, 256);
    const signature = typedString(attrs?.tx_hash, SIGNATURE);
    const observedAt = timestamp(attrs?.block_timestamp);
    const sold = attrs?.from_token_address === tokenAddress && typedString(attrs.to_token_address, ADDRESS) && attrs.to_token_address !== tokenAddress;
    const bought = attrs?.to_token_address === tokenAddress && typedString(attrs.from_token_address, ADDRESS) && attrs.from_token_address !== tokenAddress;
    if (!id || !signature || ids.has(id) || attrs?.tx_from_address !== walletAddress || observedAt === null
      || observedAt <= 0 || observedAt > cutoff || attrs.is_anomalous !== false || (!sold && !bought)) continue;
    ids.add(id);
    const tokenQuantity = price(sold ? attrs.from_token_amount : attrs.to_token_amount);
    const counterpartQuantity = price(sold ? attrs.to_token_amount : attrs.from_token_amount);
    const counterpartUnitUsd = price(sold ? attrs.price_to_in_usd : attrs.price_from_in_usd);
    const estimatedFillUnitUsd = tokenQuantity && counterpartQuantity && counterpartUnitUsd
      ? price((counterpartQuantity * counterpartUnitUsd) / tokenQuantity) : null;
    entries.push({
      id, direction: sold ? 'sell' : 'buy', observedAt: iso(observedAt),
      poolAddress: typedString(attrs.pool_address, ADDRESS),
      signature, transactionUrl: `https://explorer.solana.com/tx/${signature}`,
      tokenQuantity, counterpartMint: sold ? attrs.to_token_address : attrs.from_token_address, estimatedFillUnitUsd,
    });
  }
  return { entries, sampledRows: page.length, invalidRows: page.length - entries.length, hasMore: Boolean(body.meta?.next_cursor) };
}

function prepareWalletFills(input) {
  const options = fillOptions(input);
  const { walletAddress, tokenAddress, limit, maxReferenceAgeMinutes } = options;
  return async (client) => {
    const cutoff = Date.now();
    const trades = await fetchSource(client, WALLET_FILLS, 'wallet_trades', `${SOLANA_PATH}/wallets/${walletAddress}/trades`,
      { token: tokenAddress, per_page: limit, include_anomalous: false }, (body) => walletTrades(body, options, cutoff));
    failSource(trades);
    const keyFor = ({ observedAt }) => Date.parse(observedAt);
    const sources = [trades];
    const eligible = trades.value.entries.filter(({ estimatedFillUnitUsd }) => estimatedFillUnitUsd !== null);
    const timestamps = [...new Set(eligible.map(keyFor))];
    const evidence = new Map(await Promise.all(timestamps.map(async (epoch) => {
      const run = prepareHistoricalPrice({ tokenAddress, interval: '5m', timestamp: iso(epoch), maxLagSeconds: 60 * maxReferenceAgeMinutes });
      const source = await collect(`pre_fill_price:${epoch}`, () => run({
        get: (path, query) => client.get(path, query, { toolId: WALLET_FILLS }),
      }), (data) => data);
      return [epoch, source];
    })));
    sources.push(...evidence.values());
    const fills = trades.value.entries.map((fill) => {
      const reference = evidence.get(keyFor(fill));
      const referenceUnitUsd = fill.estimatedFillUnitUsd !== null ? reference?.value?.priceUsd ?? null : null;
      const side = fill.direction === 'buy' ? 1 : -1;
      const adverse = referenceUnitUsd === null ? null : (fill.estimatedFillUnitUsd / referenceUnitUsd - 1) * 10_000 * side;
      return {
        ...fill,
        referenceUnitUsd, referenceObservedAt: referenceUnitUsd === null ? null : reference.value.observedAt,
        adverseBasisPoints: Number.isFinite(adverse) ? adverse : null,
        evidence: ['wallet_trades', ...(reference ? [reference.coverage.source] : [])],
      };
    });
    return output({
      sources,
      value: { walletAddress, tokenAddress, fills, limit, sampledRows: trades.value.sampledRows, hasMore: trades.value.hasMore,
        maxReferenceAgeMinutes, notes: [
          'Execution price is estimated from the exact swap amounts and CoinGecko’s USD price for the counterpart token.',
          'The benchmark is the latest fully closed five-minute candle available before a reported swap, from CoinGecko’s selected token pool.',
          'Positive basis points indicate a less favorable price than the benchmark. The sample may contain individual swap legs.',
          'The provider defaults to a seven-day trade window. The result covers one returned page.',
        ] },
      useful: fills.length > 0,
      incomplete: fills.some(({ adverseBasisPoints }) => adverseBasisPoints === null),
    });
  };
}

const treasuryProperties = {
  entityId: { type: 'string', pattern: COIN_ID.source },
  limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
  maxPriceAgeMinutes: { type: 'integer', minimum: 1, maximum: 1_440, default: 30 },
};

function treasuryHoldings(body, entityId) {
  if (body?.id !== entityId) throw invalidResponse();
  const reported = rows(body.holdings);
  const holdings = reported.flatMap((position) => {
    const coinId = typedString(position?.coin_id, COIN_ID);
    const amount = numeric(position?.amount, 0);
    return coinId && amount !== null ? [{ coinId, amount, reportedCostUsd: numeric(position.total_entry_value_usd, 0) }] : [];
  });
  return { name: label(body.name), holdings, invalidRows: reported.length - holdings.length,
    reportedTotalUsd: numeric(body.total_treasury_value_usd, 0) };
}

function epochMs(seconds) {
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 253_402_300_800 ? seconds * 1000 : null;
}

function prepareTreasuryExposure(input) {
  validateKeys(input, treasuryProperties);
  const { entityId, limit = 10, maxPriceAgeMinutes = 30 } = input;
  if (!typedString(entityId, COIN_ID)) throw invalid('Provide a valid CoinGecko entityId.');
  integer(limit, 'limit', 1, 20);
  integer(maxPriceAgeMinutes, 'maxPriceAgeMinutes', 1, 1_440);
  return async (client) => {
    const entity = await fetchSource(client, TREASURY_EXPOSURE, 'treasury_holdings', `/public_treasury/${entityId}`, {},
      (body) => treasuryHoldings(body, entityId));
    failSource(entity);
    const holdings = entity.value.holdings.slice(0, limit);
    const ids = [...new Set(holdings.map(({ coinId }) => coinId))];
    const prices = ids.length ? await fetchSource(client, TREASURY_EXPOSURE, 'coin_prices', '/simple/price',
      { ids: ids.join(','), vs_currencies: 'usd', include_last_updated_at: true }, (body) => {
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidResponse();
        return body;
      }) : null;
    const cutoff = Date.now();
    const positions = holdings.map((holding) => {
      const record = prices?.value && Object.hasOwn(prices.value, holding.coinId) ? prices.value[holding.coinId] : null;
      const observedAt = epochMs(record?.last_updated_at);
      const reportedPrice = price(record?.usd);
      const fresh = observedAt !== null && observedAt <= cutoff && cutoff - observedAt <= maxPriceAgeMinutes * 60_000;
      const valueUsd = reportedPrice && fresh ? numeric(holding.amount * reportedPrice, 0) : null;
      const delta = valueUsd !== null && holding.reportedCostUsd !== null ? valueUsd - holding.reportedCostUsd : null;
      return { ...holding, valueUsd, priceObservedAt: iso(observedAt), deltaToReportedCostUsd: delta,
        status: valueUsd === null ? 'price_unavailable' : 'valued' };
    });
    const priced = positions.filter(({ status }) => status === 'valued');
    const pricedTotal = numeric(priced.reduce((sum, { valueUsd }) => sum + valueUsd, 0), 0);
    const valuedSubsetUsd = priced.length ? pricedTotal : null;
    return output({
      sources: prices ? [entity, prices] : [entity],
      value: {
        network: 'global', entityId, name: entity.value.name, limit, maxPriceAgeMinutes,
        reportedTotalUsd: entity.value.reportedTotalUsd, valuedSubsetUsd, availablePositions: entity.value.holdings.length,
        positions: positions.map((position) => ({ ...position, shareOfValuedSubsetPct: valuedSubsetUsd > 0 && position.valueUsd !== null
          ? (100 * position.valueUsd) / valuedSubsetUsd : null })),
        notes: ['USD marks use current prices and reported holdings. Allocation is scoped to the valued subset. Company NAV requires assets and liabilities beyond crypto holdings.'],
      },
      useful: positions.length > 0,
      incomplete: positions.length !== priced.length,
    });
  };
}

const rotationProperties = {
  categoryIds: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'string', pattern: COIN_ID.source } },
  maxSkewMinutes: { type: 'integer', minimum: 1, maximum: 60, default: 15 },
};

function prepareMarketRotation(input) {
  validateKeys(input, rotationProperties);
  const { categoryIds, maxSkewMinutes = 15 } = input;
  if (!Array.isArray(categoryIds) || categoryIds.length < 1 || categoryIds.length > 8
    || new Set(categoryIds).size !== categoryIds.length || categoryIds.some((id) => !typedString(id, COIN_ID))) {
    throw invalid('categoryIds must contain 1–8 distinct CoinGecko category IDs.');
  }
  integer(maxSkewMinutes, 'maxSkewMinutes', 1, 60);
  return async (client) => {
    const [categories, global] = await Promise.all([
      fetchSource(client, ROTATION, 'categories', '/coins/categories', {}, (body) => rows(body)),
      fetchSource(client, ROTATION, 'global', '/global', {}, (body) => {
        if (!body?.data) throw invalidResponse();
        return { volume24hUsd: price(body.data.total_volume?.usd), observedAt: epochMs(body.data.updated_at) };
      }),
    ]);
    failSource(categories);
    const byId = new Map(categories.value.filter((row) => categoryIds.includes(row?.id)).map((row) => [row.id, row]));
    const entries = categoryIds.map((id) => {
      const row = byId.get(id);
      const at = timestamp(row?.updated_at);
      const volume24hUsd = numeric(row?.volume_24h, 0);
      const denominator = global.value?.volume24hUsd;
      const denominatorAt = global.value?.observedAt ?? null;
      const aligned = at !== null && denominatorAt !== null && Math.abs(at - denominatorAt) <= maxSkewMinutes * 60_000;
      return {
        id, status: row ? 'observed' : 'unavailable', name: label(row?.name), observedAt: iso(at), volume24hUsd,
        marketCapUsd: numeric(row?.market_cap, 0), marketCapChange24hPct: numeric(row?.market_cap_change_24h),
        shareOfGlobalVolumePct: aligned && denominator && volume24hUsd !== null ? numeric((volume24hUsd / denominator) * 100, 0) : null,
      };
    });
    return output({
      sources: [categories, global],
      value: { network: 'global', maxSkewMinutes, entries, globalVolume24hUsd: global.value?.volume24hUsd ?? null,
        globalObservedAt: iso(global.value?.observedAt ?? null), notes: [
          'Category membership can overlap. Category shares describe each category independently and should not be added.',
          'Market-cap movement and share describe current CoinGecko observations. The response can serve as a baseline for future snapshots.',
        ] },
      useful: entries.some(({ status }) => status === 'observed'),
      incomplete: entries.some(({ shareOfGlobalVolumePct }) => shareOfGlobalVolumePct === null),
    });
  };
}

const recapProperties = {
  categoryLimit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
  minCategoryVolumeUsd: { type: 'integer', minimum: 0, maximum: 10_000_000_000, default: 10_000_000 },
  includeTrending: { type: 'boolean', default: true },
};

function globalSnapshot(body) {
  const data = body?.data;
  if (!data || typeof data !== 'object') throw invalidResponse();
  return {
    observedAt: epochMs(data.updated_at),
    marketCapUsd: numeric(data.total_market_cap?.usd, 0),
    volume24hUsd: numeric(data.total_volume?.usd, 0),
    marketCapChange24hPct: numeric(data.market_cap_change_percentage_24h_usd),
    btcDominancePct: numeric(data.market_cap_percentage?.btc, 0),
    ethDominancePct: numeric(data.market_cap_percentage?.eth, 0),
    activeCryptocurrencies: Number.isSafeInteger(data.active_cryptocurrencies) ? data.active_cryptocurrencies : null,
  };
}

function trendingCoins(body) {
  if (!Array.isArray(body?.coins)) throw invalidResponse();
  return body.coins.slice(0, 15).map(({ item } = {}) => ({
    id: typedString(item?.id, COIN_ID),
    name: label(item?.name),
    symbol: label(item?.symbol, 32),
    marketCapRank: Number.isSafeInteger(item?.market_cap_rank) ? item.market_cap_rank : null,
    priceUsd: price(item?.data?.price),
    priceChange24hPct: numeric(item?.data?.price_change_percentage_24h?.usd),
  })).filter(({ id }) => id);
}

function prepareDailyRecap(input) {
  validateKeys(input, recapProperties);
  const { categoryLimit = 5, minCategoryVolumeUsd = 10_000_000, includeTrending = true } = input;
  integer(categoryLimit, 'categoryLimit', 1, 10);
  integer(minCategoryVolumeUsd, 'minCategoryVolumeUsd', 0, 10_000_000_000);
  boolean(includeTrending, 'includeTrending');
  return async (client) => {
    const [global, categories, trending] = await Promise.all([
      fetchSource(client, DAILY_RECAP, 'global', '/global', {}, globalSnapshot),
      fetchSource(client, DAILY_RECAP, 'categories', '/coins/categories', { order: 'market_cap_change_24h_desc' }, (body) => rows(body)),
      includeTrending ? fetchSource(client, DAILY_RECAP, 'trending', '/search/trending', {}, trendingCoins) : null,
    ]);
    if (global.error && categories.error) failSource(global);
    const eligible = (categories.value ?? []).map((row) => ({
      id: typedString(row?.id, COIN_ID), name: label(row?.name), observedAt: iso(timestamp(row?.updated_at)),
      marketCapUsd: numeric(row?.market_cap, 0), marketCapChange24hPct: numeric(row?.market_cap_change_24h),
      volume24hUsd: numeric(row?.volume_24h, 0),
    })).filter((row) => row.id && row.marketCapChange24hPct !== null && row.volume24hUsd !== null
      && row.volume24hUsd >= minCategoryVolumeUsd);
    const ranked = [...eligible].sort((a, b) => b.marketCapChange24hPct - a.marketCapChange24hPct || a.id.localeCompare(b.id));
    const leaders = ranked.slice(0, categoryLimit);
    const laggards = ranked.slice(-categoryLimit).reverse().filter((row) => !leaders.includes(row));
    const market = global.value;
    const sources = [global, categories, ...(trending ? [trending] : [])];
    return output({
      sources,
      value: {
        network: 'global',
        recapDate: new Date().toISOString().slice(0, 10),
        policy: { categoryLimit, minCategoryVolumeUsd, includeTrending, rankBy: 'category_market_cap_change_24h_pct' },
        market,
        categories: { eligible: eligible.length, leaders, laggards },
        trending: trending ? trending.value : null,
        notes: [
          'All changes are rolling 24-hour CoinGecko observations at fetch time, not calendar-day closes.',
          'Categories overlap. Rank them independently and do not add their values.',
          'Trending reflects CoinGecko search interest, not price performance or a recommendation.',
        ],
      },
      useful: Boolean(market) || leaders.length > 0,
      incomplete: !market || !leaders.length || (includeTrending && !trending?.value),
    });
  };
}

export const EXPANSION_TOOLS = [
  {
    id: WALLET_EVENT,
    name: 'Solana Wallet Event Impact',
    description: 'Connect top wallet holdings to CoinGecko insights by exact coin identity and measure observed moves between closed Solana candles.',
    tags: ['wallet', 'portfolio', 'event', 'insight', 'news', 'exposure', 'pnl', 'solana'],
    required: ['walletAddress'],
    properties: holdingProperties,
    examples: [{ walletAddress: 'FUBVxWEmxHbm3H9TbLgEQQ6d8bvsdw4sgkNJysFeSLRG', holdingLimit: 3 }],
    endpoint: 'CoinGecko wallet balances and PnL, insights, and Solana token OHLCV',
    docsUrl: `${DOCS}insights`,
    maxProviderCalls: 2 + 2 * MAX_HOLDINGS,
    estimateProviderCalls(input) {
      const { holdingLimit, includePnl } = walletOptions(input);
      return 1 + Number(includePnl) + 2 * holdingLimit;
    },
    prepare: prepareWalletEvent,
  },
  {
    id: ASSET_VENUES,
    name: 'Solana Tokenized Asset Venue Compare',
    description: 'Find exact Solana issuer tokens for a real-world asset and compare their DEX venues, liquidity, snapshots, and recent trade observations.',
    tags: ['solana', 'rwa', 'tokenized assets', 'issuer', 'dex', 'venue', 'liquidity', 'comparison'],
    required: ['assetId'],
    properties: venueProperties,
    examples: [{ assetId: 'gold', variantLimit: 2, venuesPerVariant: 2 }],
    endpoint: 'CoinGecko RWA identity, Solana token pools, and recent pool trades',
    docsUrl: `${DOCS}rwas-id`,
    maxProviderCalls: 1 + 2 * MAX_VARIANTS,
    estimateProviderCalls(input) {
      const { variantLimit, includeRecentTrade } = venueOptions(input);
      return 1 + variantLimit * (1 + Number(includeRecentTrade));
    },
    prepare: prepareAssetVenues,
  },
  {
    id: WALLET_FILLS,
    name: 'Solana Wallet Fill Quality',
    description: 'Compare wallet swaps involving one mint with the nearest pre-fill closed market candle. Positive basis points indicate a less favorable fill.',
    tags: ['solana', 'wallet', 'fills', 'trades', 'execution quality', 'historical', 'comparison'],
    required: ['walletAddress', 'tokenAddress'],
    properties: fillProperties,
    examples: [{ walletAddress: '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP', tokenAddress: 'So11111111111111111111111111111111111111112' }],
    endpoint: 'CoinGecko wallet trades and Solana token OHLCV',
    docsUrl: `${DOCS}wallet-trades`,
    maxProviderCalls: 6,
    estimateProviderCalls(input) {
      return 1 + fillOptions(input).limit;
    },
    prepare: prepareWalletFills,
  },
  {
    id: TREASURY_EXPOSURE,
    name: 'Public Crypto Treasury Exposure',
    description: 'Value reported public treasury crypto positions with timestamped exact CoinGecko coin prices and calculate exposure shares and changes from reported costs.',
    tags: ['crypto', 'treasury', 'exposure', 'valuation', 'cost basis', 'company', 'holdings'],
    required: ['entityId'],
    properties: treasuryProperties,
    examples: [{ entityId: 'strategy' }],
    endpoint: 'CoinGecko public treasury positions and batched simple price',
    docsUrl: `${DOCS}public-treasury-entity`,
    maxProviderCalls: 2,
    prepare: prepareTreasuryExposure,
  },
  {
    id: ROTATION,
    name: 'Crypto Category Market Rotation',
    description: 'Compare current category market cap changes and each category’s 24-hour trading volume share using time-aligned global observations.',
    tags: ['crypto', 'category', 'sector', 'market rotation', 'volume', 'market cap', 'analytics'],
    required: ['categoryIds'],
    properties: rotationProperties,
    examples: [{ categoryIds: ['solana-ecosystem', 'stablecoins'] }],
    endpoint: 'CoinGecko market data by category and global market data',
    docsUrl: `${DOCS}coins-categories`,
    maxProviderCalls: 2,
    prepare: prepareMarketRotation,
  },
  {
    id: DAILY_RECAP,
    name: 'Crypto Daily Market Recap',
    description: 'Summarize the market in one call: global market cap, volume and dominance, the leading and lagging categories by 24-hour market cap change, and CoinGecko trending coins.',
    tags: ['crypto', 'daily', 'recap', 'summary', 'market', 'category', 'sector', 'trending', 'dominance', 'rotation'],
    required: [],
    properties: recapProperties,
    examples: [{ categoryLimit: 5 }],
    endpoint: 'CoinGecko global market data, categories, and trending search',
    docsUrl: `${DOCS}coins-categories`,
    maxProviderCalls: 3,
    estimateProviderCalls: ({ includeTrending = true } = {}) => (includeTrending === false ? 2 : 3),
    prepare: prepareDailyRecap,
  },
].map(({ properties, ...tool }) => ({
  ...tool,
  provider: 'cryptonode',
  sourceProviders: ['coingecko'],
  input: Object.fromEntries(Object.entries(properties).map(([name, { type }]) => [name, type])),
  inputSchema: { type: 'object', properties, required: tool.required, additionalProperties: false },
}));
