import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';

const NETWORK = 'solana';
const BATCH_ID = 'cn.solana.batch_prices';
const HISTORICAL_PRICE_ID = 'cn.solana.historical_price';
const CANDLES_ID = 'cn.solana.candles';
const BATCH_LIMIT = 50;
const CANDLE_LIMIT = 500;
const DEFAULT_INTERVAL = '1h';
const INTERVALS = {
  '1m': { timeframe: 'minute', aggregate: 1, seconds: 60 },
  '5m': { timeframe: 'minute', aggregate: 5, seconds: 300 },
  '15m': { timeframe: 'minute', aggregate: 15, seconds: 900 },
  '1h': { timeframe: 'hour', aggregate: 1, seconds: 3_600 },
  '4h': { timeframe: 'hour', aggregate: 4, seconds: 14_400 },
  '12h': { timeframe: 'hour', aggregate: 12, seconds: 43_200 },
  '1d': { timeframe: 'day', aggregate: 1, seconds: 86_400 },
};
const SOLANA_ADDRESS_SCHEMA = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };
const ISO_TIME_SCHEMA = { type: 'string', format: 'date-time', description: 'RFC 3339 timestamp with a time zone.' };
const SOURCE_SCHEMA = {
  tokenAddress: SOLANA_ADDRESS_SCHEMA,
  poolAddress: SOLANA_ADDRESS_SCHEMA,
  interval: { type: 'string', enum: Object.keys(INTERVALS), default: DEFAULT_INTERVAL },
};
const SOURCE_CHOICE = { oneOf: [{ required: ['tokenAddress'] }, { required: ['poolAddress'] }] };
const ATTRIBUTION = { label: 'Market data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' };
const EXAMPLE_MINT = 'So11111111111111111111111111111111111111112';
const EXAMPLE_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalidInput(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function invalidResponse(meta) {
  return new AppError('CoinGecko returned an unexpected market data response.', {
    code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: meta,
  });
}

function validateInputKeys(input, allowed) {
  if (!isRecord(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    throw invalidInput('Provide a JSON object containing only supported tool arguments.');
  }
}

function integer(value, name, max, min = 1) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalidInput(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseTimestamp(value, name) {
  const match = typeof value === 'string' && /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/i.exec(value);
  const timestamp = match ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > Date.now()) {
    throw invalidInput(`${name} must be an RFC 3339 timestamp with a time zone, between 1970 and now.`);
  }
  const [, year, month, day] = match;
  if (Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) {
    throw invalidInput(`${name} must be a valid calendar date.`);
  }
  return timestamp;
}

function finiteNumber(value, minimum = -Infinity) {
  if (typeof value === 'string' && /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(value)) {
    value = Number(value);
  }
  return Number.isFinite(value) && value >= minimum ? value : null;
}

function isoEpoch(seconds) {
  const timestamp = new Date(seconds * 1_000);
  return Number.isSafeInteger(seconds) && seconds > 0 && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : null;
}

function valueForMint(object, address) {
  return isRecord(object) && Object.hasOwn(object, address) ? object[address] : undefined;
}

function prepareBatchPrices(input) {
  validateInputKeys(input, ['tokenAddresses']);
  if (!Array.isArray(input.tokenAddresses) || input.tokenAddresses.length < 1 || input.tokenAddresses.length > BATCH_LIMIT) {
    throw invalidInput(`tokenAddresses must contain between 1 and ${BATCH_LIMIT} Solana mints.`);
  }
  const addresses = input.tokenAddresses.map((address) => validateTokenAddress(address, NETWORK));
  const batch = [...new Set(addresses)];
  const path = `/onchain/simple/networks/${NETWORK}/token_price/${batch.map(encodeURIComponent).join(',')}`;
  const query = { include_market_cap: true, include_24hr_vol: true, include_24hr_price_change: true, include_total_reserve_in_usd: true };

  return async (client) => {
    const { data: upstream, meta } = await client.get(path, query, { toolId: BATCH_ID });
    const attributes = upstream?.data?.attributes;
    if (!isRecord(attributes?.token_prices)) throw invalidResponse(meta);
    const results = addresses.map((tokenAddress) => {
      const rawPrice = valueForMint(attributes.token_prices, tokenAddress);
      const price = finiteNumber(rawPrice, 0);
      const priceUsd = price === 0 ? null : price;
      return {
        tokenAddress,
        status: priceUsd !== null ? 'available' : 'unavailable',
        reason: priceUsd !== null ? null : Object.hasOwn(attributes.token_prices, tokenAddress) ? 'invalid_price' : 'source_omitted',
        priceUsd,
        marketCapUsd: finiteNumber(valueForMint(attributes.market_cap_usd, tokenAddress), 0),
        volume24hUsd: finiteNumber(valueForMint(attributes.h24_volume_usd, tokenAddress), 0),
        priceChange24hPct: finiteNumber(valueForMint(attributes.h24_price_change_percentage, tokenAddress)),
        liquidityUsd: finiteNumber(valueForMint(attributes.total_reserve_in_usd, tokenAddress), 0),
        lastTradeAt: isoEpoch(finiteNumber(valueForMint(attributes.last_trade_timestamp, tokenAddress))),
      };
    });
    const available = results.filter((row) => row.status === 'available').length;
    const status = available === results.length ? 'complete' : available ? 'partial' : 'no_data';
    return { data: { status, network: NETWORK, currency: 'usd', pricingScope: 'coingecko_selected_pool', results, attribution: ATTRIBUTION }, meta };
  };
}

function candleSource(input) {
  const hasToken = Object.hasOwn(input, 'tokenAddress');
  const hasPool = Object.hasOwn(input, 'poolAddress');
  if (hasToken === hasPool) throw invalidInput('Provide exactly one tokenAddress or poolAddress.');
  const address = validateTokenAddress(hasToken ? input.tokenAddress : input.poolAddress, NETWORK);
  const kind = hasToken ? 'tokens' : 'pools';
  return {
    path: `/onchain/networks/${NETWORK}/${kind}/${encodeURIComponent(address)}/ohlcv`,
    scope: hasToken ? { kind: 'most_liquid_pool', tokenAddress: address } : { kind: 'pinned_pool_base_token', poolAddress: address },
  };
}

function normalizeCandles(upstream, meta, durationMs, strict) {
  const rows = upstream?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(rows)) throw invalidResponse(meta);
  const byStartTime = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 6) throw invalidResponse(meta);
    const [epoch, open, high, low, close, volume] = row;
    const startAt = isoEpoch(epoch);
    const endAt = isoEpoch(epoch + durationMs / 1_000);
    if (!startAt || !endAt || ![open, high, low, close].every((price) => Number.isFinite(price) && price > 0) || !Number.isFinite(volume) || volume < 0) {
      throw invalidResponse(meta);
    }
    const candle = { startAt, endAt, open, high, low, close, volume };
    const previous = byStartTime.get(epoch);
    if (strict && (!Number.isSafeInteger(epoch) || epoch * 1_000 % durationMs !== 0
      || low > Math.min(open, close) || high < Math.max(open, close)
      || (previous && ['open', 'high', 'low', 'close', 'volume'].some((key) => candle[key] !== previous[key])))) {
      throw invalidResponse(meta);
    }
    if (!previous) byStartTime.set(epoch, candle);
  }
  return [...byStartTime.values()].sort((left, right) => Date.parse(right.startAt) - Date.parse(left.startAt));
}

async function loadCandles(client, toolId, source, interval, cutoff, limit, { strict = false } = {}) {
  const { timeframe, aggregate, seconds } = INTERVALS[interval];
  const durationMs = seconds * 1_000;
  const query = {
    aggregate,
    before_timestamp: (strict ? Math.floor(cutoff / durationMs) * seconds : Math.ceil(cutoff / 1_000)) - 1,
    limit: limit + 1,
    currency: 'usd',
    include_empty_intervals: false,
  };
  if (source.scope.kind === 'pinned_pool_base_token') query.token = source.priceToken ?? 'base';
  const { data: upstream, meta } = await client.get(`${source.path}/${timeframe}`, query, { toolId });
  const candles = normalizeCandles(upstream, meta, durationMs, strict).filter((candle) => Date.parse(candle.endAt) <= cutoff).slice(0, limit);
  const scope = {
    ...source.scope,
    baseTokenAddress: upstream.meta?.base?.address ?? null,
    quoteTokenAddress: upstream.meta?.quote?.address ?? null,
  };
  return { candles, meta, scope, durationMs };
}

function parseInterval(input) {
  const interval = input.interval === undefined ? DEFAULT_INTERVAL : input.interval;
  if (typeof interval !== 'string' || !Object.hasOwn(INTERVALS, interval)) {
    throw invalidInput(`interval must be one of ${Object.keys(INTERVALS).join(', ')}.`);
  }
  return interval;
}

function prepareHistoricalPrice(input) {
  validateInputKeys(input, ['tokenAddress', 'poolAddress', 'interval', 'timestamp', 'maxLagSeconds']);
  const source = candleSource(input);
  const interval = parseInterval(input);
  const timestamp = parseTimestamp(input.timestamp, 'timestamp');
  const maxLagSeconds = input.maxLagSeconds === undefined ? null : integer(input.maxLagSeconds, 'maxLagSeconds', 31_536_000, 0);

  return async (client) => {
    const { candles: [candle], meta, scope } = await loadCandles(client, HISTORICAL_PRICE_ID, source, interval, timestamp, 1);
    const lagSeconds = candle ? (timestamp - Date.parse(candle.endAt)) / 1_000 : null;
    const reason = !candle ? 'no_closed_candle' : maxLagSeconds !== null && lagSeconds > maxLagSeconds ? 'max_lag_exceeded' : null;
    return {
      data: {
        status: reason === null ? 'complete' : 'no_data', reason, network: NETWORK, currency: 'usd', scope, interval,
        requestedAt: new Date(timestamp).toISOString(), observedAt: candle?.endAt ?? null,
        lagSeconds, priceUsd: reason === null ? candle.close : null, candle: reason === null ? candle : null,
        attribution: ATTRIBUTION,
      },
      meta,
    };
  };
}

function prepareCandles(input) {
  validateInputKeys(input, ['tokenAddress', 'poolAddress', 'interval', 'before', 'limit']);
  const source = candleSource(input);
  const interval = parseInterval(input);
  const before = input.before === undefined ? null : parseTimestamp(input.before, 'before');
  const limit = input.limit === undefined ? 100 : integer(input.limit, 'limit', CANDLE_LIMIT);

  return async (client) => {
    const cutoff = before ?? Date.now();
    const { candles, meta, scope, durationMs } = await loadCandles(client, CANDLES_ID, source, interval, cutoff, limit);
    const oldest = candles.at(-1);
    return {
      data: {
        status: candles.length ? 'complete' : 'no_data', network: NETWORK, currency: 'usd', scope, interval, periodSeconds: durationMs / 1_000,
        before: new Date(cutoff).toISOString(), limit, returned: candles.length, gapPolicy: 'omit_no_trade_intervals',
        nextBefore: candles.length === limit ? oldest.startAt : null,
        candles: candles.reverse(), attribution: ATTRIBUTION,
      },
      meta,
    };
  };
}

export { candleSource, loadCandles, parseTimestamp };

const tokenOhlcvDocs = 'https://docs.coingecko.com/reference/token-ohlcv-token-address';
const candleEndpoint = 'GET /onchain/networks/solana/{tokens|pools}/{address}/ohlcv/{timeframe}';

export const MARKET_TOOLS = [
  {
    id: BATCH_ID,
    name: 'Batch Solana token prices',
    description: 'Get USD prices, volume, market cap, reserves, and available last-trade times for an ordered list of up to 50 Solana mints.',
    tags: ['solana', 'token', 'batch', 'price', 'volume', 'watchlist', 'market cap'],
    required: ['tokenAddresses'],
    input: { tokenAddresses: 'array of 1–50 Solana mint addresses' },
    properties: { tokenAddresses: { type: 'array', minItems: 1, maxItems: BATCH_LIMIT, items: SOLANA_ADDRESS_SCHEMA } },
    examples: [{ tokenAddresses: [EXAMPLE_MINT, EXAMPLE_USDC] }],
    endpoint: 'GET /onchain/simple/networks/solana/token_price/{addresses}',
    docsUrl: 'https://docs.coingecko.com/reference/onchain-simple-price',
    prepare: prepareBatchPrices,
  },
  {
    id: HISTORICAL_PRICE_ID,
    name: 'Solana price at time',
    description: 'Get the USD close of the last candle fully closed at or before a requested time for a token or pinned pool.',
    tags: ['solana', 'historical', 'price', 'timestamp', 'backtest', 'candle'],
    required: ['timestamp'],
    input: { tokenAddress: 'string (one address required)', poolAddress: 'string (one address required)', timestamp: 'RFC 3339 timestamp', interval: 'candle interval (optional)', maxLagSeconds: 'integer (optional)' },
    properties: { ...SOURCE_SCHEMA, timestamp: ISO_TIME_SCHEMA, maxLagSeconds: { type: 'integer', minimum: 0, maximum: 31_536_000 } },
    choices: SOURCE_CHOICE,
    examples: [{ tokenAddress: EXAMPLE_MINT, timestamp: '2026-11-29T12:30:00Z', interval: '1h', maxLagSeconds: 7_200 }],
    endpoint: candleEndpoint,
    docsUrl: tokenOhlcvDocs,
    prepare: prepareHistoricalPrice,
  },
  {
    id: CANDLES_ID,
    name: 'Solana historical candles',
    description: 'Get up to 500 closed USD OHLCV candles from a token’s most liquid pool or a pinned pool’s base token, sorted from oldest to newest.',
    tags: ['solana', 'historical', 'candles', 'ohlcv', 'charts', 'pool', 'price', 'volume'],
    required: [],
    input: { tokenAddress: 'string (one address required)', poolAddress: 'string (one address required)', interval: 'candle interval (optional)', before: 'RFC 3339 timestamp (optional)', limit: 'integer (optional)' },
    properties: { ...SOURCE_SCHEMA, before: ISO_TIME_SCHEMA, limit: { type: 'integer', minimum: 1, maximum: CANDLE_LIMIT, default: 100 } },
    choices: SOURCE_CHOICE,
    examples: [{ tokenAddress: EXAMPLE_MINT, interval: '1h', limit: 24 }],
    endpoint: candleEndpoint,
    docsUrl: tokenOhlcvDocs,
    prepare: prepareCandles,
  },
].map(({ properties, choices, ...tool }) => ({
  ...tool,
  provider: 'cryptonode',
  sourceProviders: ['coingecko'],
  maxProviderCalls: 1,
  inputSchema: { type: 'object', properties, required: tool.required, additionalProperties: false, ...choices },
}));
