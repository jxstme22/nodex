import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';

const NETWORK = 'solana';
const SOLANA_PATH = '/onchain/networks/solana';
const PRICE_PATH = '/onchain/simple/networks/solana/token_price';
const DOCS = 'https://docs.coingecko.com/reference/';
const ATTRIBUTION = { label: 'Powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' };
const ADDRESS_PATTERN = '^[1-9A-HJ-NP-Za-km-z]{32,44}$';
const ADDRESS = { type: 'string', minLength: 32, maxLength: 44, pattern: ADDRESS_PATTERN };
const SOLANA_ADDRESS = new RegExp(ADDRESS_PATTERN);
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const ASSET_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
const TRADE_PERIODS = ['1d', '7d', '30d'];
const HISTORY_DAYS = [7, 30];

function optionalText(value) {
  return typeof value === 'string' && value.length ? value : null;
}

function decimal(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value)) ? value : null;
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function addressOrNull(value) {
  return typeof value === 'string' && SOLANA_ADDRESS.test(value) ? value : null;
}

function timestamp(value) {
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function epochSeconds(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 253_402_300_800 ? new Date(seconds * 1000).toISOString() : null;
}

function inputError(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function upstreamSchemaError() {
  return new AppError('CoinGecko returned an unexpected response structure.', {
    code: 'COINGECKO_INVALID_RESPONSE', status: 502,
  });
}

function validateOptional(value, options, message) {
  if (value !== undefined && !options.includes(value)) throw inputError(message);
}

function validateLimit(value, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw inputError(`limit must be an integer between 1 and ${max}.`);
  }
}

function list(value) {
  if (!Array.isArray(value)) throw upstreamSchemaError();
  return value;
}

function normalizeRows(rows, limit, normalize) {
  const sample = rows.slice(0, limit);
  const entries = sample.map(normalize).filter(Boolean);
  if (sample.length && !entries.length) throw upstreamSchemaError();
  return { entries, invalidRows: sample.length - entries.length };
}

function readPage(body, limit, normalize) {
  const rows = list(body?.data);
  const cursor = body.meta?.next_cursor;
  const hasMore = rows.length > limit || (typeof cursor === 'string' && cursor.length > 0) ? true
    : cursor === null || rows.length < limit ? false : null;
  return { limit, hasMore, ...normalizeRows(rows, limit, normalize) };
}

function sourceMetadata(meta) {
  const { fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus } = meta ?? {};
  return { fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus };
}

async function readSource(client, { toolId, source, path, query, normalize }) {
  const identity = { source, provider: 'coingecko' };
  let meta;
  try {
    const response = await client.get(path, query, { toolId });
    meta = response.meta;
    const value = normalize(response.data);
    return {
      value,
      coverage: { ...identity, ...sourceMetadata(meta), status: value.invalidRows ? 'partial' : 'success' },
    };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return {
      value: null,
      error,
      coverage: {
        ...identity, ...sourceMetadata(meta ?? error.details), status: 'failed',
        error: error.code, message: error.message,
      },
    };
  }
}

function sourceResult(data, results, { noData = false } = {}) {
  const coverage = results.map(({ coverage }) => coverage);
  if (results.every(({ error }) => error)) {
    const { error } = results[0];
    throw new AppError(error.message, {
      code: error.code, status: error.status, details: { ...error.details, coverage },
    });
  }
  const status = coverage.some(({ status }) => status !== 'success') ? 'partial' : noData ? 'no_data' : 'complete';
  const first = coverage.find((entry) => entry.status !== 'failed') ?? coverage[0];
  return {
    status,
    data: { network: NETWORK, status, attribution: ATTRIBUTION, ...data, coverage },
    meta: { provider: 'coingecko', ...sourceMetadata(first) },
  };
}

function normalizePoolEvent(row, kinds) {
  const event = row?.attributes;
  const id = optionalText(row?.id);
  const observedAt = timestamp(event?.block_timestamp);
  if (!id || !observedAt || !kinds.includes(event.kind)) return null;
  const signature = optionalText(event.tx_hash);
  return {
    id, kind: event.kind, observedAt, signature,
    transactionUrl: signature && SIGNATURE.test(signature) ? `https://explorer.solana.com/tx/${signature}` : null,
    slot: integer(event.block_number),
    volumeUsd: decimal(event.volume_in_usd),
  };
}

function normalizeTrade(row) {
  const event = normalizePoolEvent(row, ['buy', 'sell']);
  if (!event) return null;
  const fields = row.attributes;
  return {
    ...event,
    fromTokenAddress: addressOrNull(fields.from_token_address),
    toTokenAddress: addressOrNull(fields.to_token_address),
    fromAmount: decimal(fields.from_token_amount),
    toAmount: decimal(fields.to_token_amount),
    anomalous: typeof fields.is_anomalous === 'boolean' ? fields.is_anomalous : null,
  };
}

function normalizeLiquidityEvent(row) {
  const event = normalizePoolEvent(row, ['add', 'remove']);
  if (!event) return null;
  const fields = row.attributes;
  return {
    ...event,
    baseTokenAddress: addressOrNull(fields.base_token_address),
    quoteTokenAddress: addressOrNull(fields.quote_token_address),
    baseAmount: decimal(fields.base_token_amount),
    quoteAmount: decimal(fields.quote_token_amount),
  };
}

function summarizeSample(page) {
  if (!page) return null;
  const kinds = Object.create(null);
  let pricedCount = 0;
  let volume = 0;
  for (const event of page.entries) {
    kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
    if (event.volumeUsd !== null) {
      volume += Number(event.volumeUsd);
      pricedCount++;
    }
  }
  return {
    countsByKind: kinds,
    pricedCount,
    observedVolumeUsd: pricedCount && Number.isFinite(volume) ? volume : null,
  };
}

export { addressOrNull, decimal, normalizeLiquidityEvent, normalizeTrade, readPage, sourceMetadata, summarizeSample };

function preparePoolActivity({ poolAddress, limit = 20, tradePeriod = '1d', includeLiquidity = true }) {
  const address = validateTokenAddress(poolAddress, NETWORK);
  validateLimit(limit, 50);
  validateOptional(tradePeriod, TRADE_PERIODS, 'tradePeriod must be 1d, 7d, or 30d.');
  if (typeof includeLiquidity !== 'boolean') throw inputError('includeLiquidity must be a boolean.');
  const path = `${SOLANA_PATH}/pools/${address}`;
  return async (client) => {
    const queries = [{
      source: 'trades', path: `${path}/trades`, query: { trading_period: tradePeriod, token: 'base', per_page: limit },
      normalize: (data) => readPage(data, limit, normalizeTrade),
    }];
    if (includeLiquidity) {
      queries.push({
        source: 'liquidity_events', path: `${path}/liquidity_events`, query: { per_page: limit },
        normalize: (data) => readPage(data, limit, normalizeLiquidityEvent),
      });
    }
    const sources = await Promise.all(queries.map((query) => readSource(client, { toolId: 'cn.solana.pool_activity', ...query })));
    const trades = sources[0].value;
    const liquidity = sources[1]?.value ?? null;
    return sourceResult({
      poolAddress: address, tradePeriod, liquidityRequested: includeLiquidity, trades, liquidity,
      summary: { trades: summarizeSample(trades), liquidity: summarizeSample(liquidity) },
      notes: [
        'Trade direction is relative to the pool base token. Totals cover returned rows with a value.',
        'Liquidity event coverage is PumpSwap and Meteora DAMM v2 from May 2026. The event sample uses its own latest-page window.',
      ],
    }, sources, { noData: !trades?.entries.length && !liquidity?.entries.length });
  };
}

function normalizeHolder(row) {
  const address = addressOrNull(row?.address);
  const rank = integer(row?.rank);
  if (!address || !rank) return null;
  const percent = decimal(row.percentage);
  return {
    address, rank, label: optionalText(row.label), amount: decimal(row.amount),
    percentage: percent !== null && Number(percent) <= 100 ? Number(percent) : null,
    valueUsd: decimal(row.value),
    explorerUrl: `https://explorer.solana.com/address/${address}`,
  };
}

function normalizeHolderCount(row) {
  if (!Array.isArray(row)) return null;
  const observedAt = timestamp(row[0]);
  const count = integer(row[1]);
  return observedAt && count !== null ? { observedAt, count } : null;
}

function prepareHolderSnapshot({ tokenAddress, limit = 10, historyDays }) {
  const address = validateTokenAddress(tokenAddress, NETWORK);
  validateLimit(limit, 40);
  validateOptional(historyDays, HISTORY_DAYS, 'historyDays must be 7 or 30.');
  const path = `${SOLANA_PATH}/tokens/${address}`;
  return async (client) => {
    const queries = [{
      source: 'top_holders', path: `${path}/top_holders`, query: { holders: limit },
      normalize: (body) => {
        const attributes = body?.data?.attributes;
        return {
          limit, observedAt: timestamp(attributes?.last_updated_at),
          ...normalizeRows(list(attributes?.holders), limit, normalizeHolder),
        };
      },
    }];
    if (historyDays !== undefined) {
      queries.push({
        source: 'holder_count_history', path: `${path}/holders_chart`, query: { days: historyDays },
        normalize: (body) => {
          const points = list(body?.data?.attributes?.token_holders_list);
          const result = normalizeRows(points, points.length, normalizeHolderCount);
          return {
            days: historyDays,
            ...result,
            entries: result.entries.sort((a, b) => a.observedAt.localeCompare(b.observedAt)),
          };
        },
      });
    }
    const sources = await Promise.all(queries.map((query) => readSource(client, { toolId: 'cn.solana.holder_snapshot', ...query })));
    const snapshot = sources[0].value;
    const holders = snapshot?.entries;
    const listedHolderPercentage = holders?.length && holders.every(({ percentage }) => percentage !== null)
      ? holders.reduce((sum, { percentage }) => sum + percentage, 0) : null;
    return sourceResult({
      tokenAddress: address, snapshot, history: sources[1]?.value ?? null, listedHolderPercentage,
      notes: [
        'CoinGecko holder data is beta. Listed percentages describe the returned holder rows.',
        'Historical points report holder counts. Concentration is available for the latest snapshot only.',
      ],
    }, sources, { noData: !holders?.length && !sources[1]?.value?.entries.length });
  };
}

function fromRawBalance(raw, decimals) {
  if (typeof raw !== 'string' || !/^\d{1,100}$/.test(raw) || decimals === null || decimals > 255) return null;
  if (!decimals) return raw;
  const padded = raw.padStart(decimals + 1, '0');
  const fractional = padded.slice(-decimals).replace(/0+$/, '');
  return fractional ? `${padded.slice(0, -decimals)}.${fractional}` : padded.slice(0, -decimals);
}

function normalizeWalletHolding(row) {
  if (row?.network !== NETWORK || typeof row.address !== 'string' || !row.address) return null;
  const decimals = integer(row.decimals);
  const balanceRaw = typeof row.balance_raw === 'string' && /^\d{1,100}$/.test(row.balance_raw) ? row.balance_raw : null;
  return {
    address: row.address,
    type: optionalText(row.token_type),
    name: optionalText(row.name),
    symbol: optionalText(row.symbol),
    decimals,
    balanceRaw,
    balance: decimal(row.balance) ?? fromRawBalance(balanceRaw, decimals),
    priceUsd: decimal(row.price_usd),
    valueUsd: decimal(row.value_usd),
    reserveUsd: decimal(row.total_reserve_in_usd),
  };
}

function prepareWalletSnapshot({ walletAddress, limit = 20 }) {
  const address = validateTokenAddress(walletAddress, NETWORK);
  validateLimit(limit, 100);
  return async (client) => {
    const source = await readSource(client, {
      toolId: 'cn.solana.wallet_snapshot', source: 'wallet_balances', path: `/onchain/wallets/${address}/balances`,
      query: { networks: NETWORK, per_page: limit, page: 1, sort: 'value_usd_desc' },
      normalize: (body) => {
        const data = body?.data?.attributes;
        if (data?.wallet_address !== address) throw upstreamSchemaError();
        const balances = list(data.balances);
        const solana = list(data.networks).find((record) => record?.network === NETWORK);
        const totalHoldings = integer(data.total_holdings);
        const totalValueUsd = decimal(data.total_value_usd);
        const total = Number(totalValueUsd);
        const sample = normalizeRows(balances, limit, normalizeWalletHolding);
        return {
          limit, totalHoldings, totalValueUsd, observedAt: timestamp(solana?.last_updated_at),
          hasMore: balances.length > limit || (totalHoldings !== null && totalHoldings > balances.length) ? true
            : totalHoldings !== null || balances.length < limit ? false : null,
          invalidRows: sample.invalidRows,
          holdings: sample.entries.map((holding) => {
            const percentage = holding.valueUsd !== null && total > 0 ? (Number(holding.valueUsd) / total) * 100 : NaN;
            return { ...holding, allocationPercentage: Number.isFinite(percentage) ? percentage : null };
          }),
        };
      },
    });
    return sourceResult({
      walletAddress: address, ...source.value,
      notes: ['Totals are CoinGecko-reported for Solana. Allocation percentages use the reported USD total; unpriced holdings have null allocation.'],
    }, [source], { noData: !source.value?.holdings.length && !source.value?.totalHoldings });
  };
}

function prepareTokenizedAsset({ assetId, limit = 10 }) {
  if (typeof assetId !== 'string' || !ASSET_ID.test(assetId)) throw inputError('Provide a valid CoinGecko assetId.');
  validateLimit(limit, 20);
  const toolId = 'cn.solana.tokenized_asset_compare';
  return async (client) => {
    const asset = await readSource(client, {
      toolId, source: 'rwa_identity', path: `/rwas/${assetId}`, query: { tokens: true },
      normalize: (data) => {
        if (data?.id !== assetId) throw upstreamSchemaError();
        const solana = list(data.tokens).filter((token) => token?.platforms?.solana != null);
        const variants = new Map();
        for (const token of solana) {
          const address = addressOrNull(token.platforms.solana);
          if (address && !variants.has(address)) {
            variants.set(address, {
              address, coinGeckoId: optionalText(token.id), symbol: optionalText(token.symbol),
              name: optionalText(token.name), issuer: optionalText(token.issuer_details?.name),
            });
          }
        }
        if (solana.length && !variants.size) throw upstreamSchemaError();
        return {
          name: optionalText(data.name), symbol: optionalText(data.symbol), assetType: optionalText(data.asset_type),
          totalVariants: variants.size, entries: [...variants.values()].slice(0, limit),
          invalidRows: solana.filter((token) => !addressOrNull(token.platforms.solana)).length,
        };
      },
    });
    const sources = [asset];
    const entries = asset.value?.entries ?? [];
    let market = null;
    if (entries.length) {
      const prices = await readSource(client, {
        toolId, source: 'solana_reference_prices',
        path: `${PRICE_PATH}/${entries.map(({ address }) => address).join(',')}`,
        query: { include_24hr_vol: true, include_total_reserve_in_usd: true },
        normalize: (body) => {
          const data = body?.data?.attributes;
          if (!data?.token_prices || typeof data.token_prices !== 'object' || Array.isArray(data.token_prices)) throw upstreamSchemaError();
          return data;
        },
      });
      sources.push(prices);
      market = prices.value;
    }
    return sourceResult({
      assetId, name: asset.value?.name ?? null, symbol: asset.value?.symbol ?? null,
      assetType: asset.value?.assetType ?? null, totalVariants: asset.value?.totalVariants ?? null,
      variants: entries.map((entry) => ({
        ...entry,
        priceUsd: decimal(market?.token_prices?.[entry.address]),
        volume24hUsd: decimal(market?.h24_volume_usd?.[entry.address]),
        reserveUsd: decimal(market?.total_reserve_in_usd?.[entry.address]),
        lastTradeAt: epochSeconds(market?.last_trade_timestamp?.[entry.address]),
      })),
      notes: ['Prices are CoinGecko references for individual Solana tokens. Each variant has its own trade timestamp and may have no usable price.'],
    }, sources, { noData: entries.length === 0 });
  };
}

function limitSchema(maximum, defaultValue) {
  return { type: 'integer', minimum: 1, maximum, default: defaultValue };
}

function tool({ properties, required, prepare, ...definition }) {
  return {
    provider: 'cryptonode', sourceProviders: ['coingecko'], ...definition, required,
    input: Object.fromEntries(Object.entries(properties).map(([name, { type }]) => [name, type])),
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    prepare(args = {}) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw inputError('Arguments must be a JSON object.');
      if (Object.keys(args).some((key) => !Object.hasOwn(properties, key))) throw inputError('Arguments include an unsupported field.');
      return prepare(args);
    },
  };
}

export const ACTIVITY_TOOLS = [
  tool({
    id: 'cn.solana.pool_activity', name: 'Pool Activity',
    description: 'Get a bounded page of Solana pool trades and optionally add or remove liquidity events on PumpSwap and Meteora DAMM v2.',
    tags: ['solana', 'pools', 'trades', 'swaps', 'liquidity', 'dex', 'volume'],
    endpoint: 'GET /onchain/networks/solana/pools/{poolAddress}/trades and /liquidity_events',
    docsUrl: `${DOCS}pool-trades-contract-address`, maxProviderCalls: 2,
    estimateProviderCalls: ({ includeLiquidity }) => includeLiquidity === false ? 1 : 2,
    examples: [{ poolAddress: 'G9YxfMcZQiW7EmsU1Asxuomcm5iQrBDKpbozuTM2iwne', limit: 10 }],
    required: ['poolAddress'],
    properties: {
      poolAddress: ADDRESS, limit: limitSchema(50, 20), tradePeriod: { type: 'string', enum: TRADE_PERIODS, default: '1d' },
      includeLiquidity: { type: 'boolean', default: true },
    },
    prepare: preparePoolActivity,
  }),
  tool({
    id: 'cn.solana.holder_snapshot', name: 'Holder Snapshot',
    description: 'Inspect up to 40 CoinGecko top holder rows for a Solana mint and optionally get historical holder counts.',
    tags: ['solana', 'tokens', 'holders', 'concentration', 'supply', 'distribution', 'history'],
    endpoint: 'GET /onchain/networks/solana/tokens/{tokenAddress}/top_holders and /holders_chart',
    docsUrl: `${DOCS}top-token-holders-token-address`, maxProviderCalls: 2,
    estimateProviderCalls: ({ historyDays }) => historyDays === undefined ? 1 : 2,
    examples: [{ tokenAddress: 'Dfh5DzRgSvvCFDoYc2ciTkMrbDfRKybA4SoFbPmApump', limit: 10, historyDays: 7 }],
    required: ['tokenAddress'],
    properties: { tokenAddress: ADDRESS, limit: limitSchema(40, 10), historyDays: { type: 'integer', enum: HISTORY_DAYS } },
    prepare: prepareHolderSnapshot,
  }),
  tool({
    id: 'cn.solana.wallet_snapshot', name: 'Wallet Snapshot',
    description: 'Read one bounded page of Solana wallet holdings with exact balances, price coverage, and USD allocations.',
    tags: ['solana', 'wallet', 'balances', 'valuation', 'portfolio', 'allocation'],
    endpoint: 'GET /onchain/wallets/{walletAddress}/balances',
    docsUrl: `${DOCS}wallet-token-balances`, maxProviderCalls: 1,
    examples: [{ walletAddress: '8wUyLahcTw85GWGxsXWNgPF7DEbMPH45zpkjJnxPYrNP', limit: 10 }],
    required: ['walletAddress'], properties: { walletAddress: ADDRESS, limit: limitSchema(100, 20) },
    prepare: prepareWalletSnapshot,
  }),
  tool({
    id: 'cn.solana.tokenized_asset_compare', name: 'Tokenized Asset Comparison',
    description: 'Compare CoinGecko-listed Solana tokens tracking one real-world asset, with reference prices, issuers, liquidity, and observations.',
    tags: ['solana', 'rwa', 'tokenized stocks', 'commodities', 'issuer', 'price', 'comparison'],
    endpoint: 'GET /rwas/{assetId} and batched Solana token prices',
    docsUrl: `${DOCS}rwas-id`, maxProviderCalls: 2,
    examples: [{ assetId: 'gold' }],
    required: ['assetId'],
    properties: { assetId: { type: 'string', minLength: 1, maxLength: 128, pattern: ASSET_ID.source }, limit: limitSchema(20, 10) },
    prepare: prepareTokenizedAsset,
  }),
];
