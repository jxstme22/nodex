import { AppError } from '../errors.mjs';

const TOOL_ID = 'cn.crypto.treasury_changes';
const SLUG = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CHANGE_WINDOWS = ['7d', '30d', '90d', '1y', 'ytd'];
const ATTRIBUTION = { label: 'Powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' };
const TRANSACTION_DOCS = 'https://docs.coingecko.com/reference/public-treasury-transaction-history';
const HOLDINGS_DOCS = 'https://docs.coingecko.com/reference/public-treasury-entity';

function invalidArgument(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function invalidResponse() {
  return new AppError('CoinGecko returned an unexpected treasury response structure.', {
    code: 'COINGECKO_INVALID_RESPONSE', status: 502,
  });
}

function slug(value) {
  return typeof value === 'string' && SLUG.test(value);
}

function dateInput(value, name) {
  if (value === undefined) return null;
  if (typeof value === 'string' && DATE.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value) return value;
  }
  throw invalidArgument(`${name} must be a valid UTC date in YYYY-MM-DD format.`);
}

function transactionDate(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const ms = value < 100_000_000_000 ? value * 1000 : value;
  if (ms >= 253_402_300_800_000) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function number(value) {
  return Number.isFinite(value) ? value : null;
}

function text(value) {
  return typeof value === 'string' && value ? value : null;
}

function sourceDocument(value) {
  if (!text(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function normalizeTransaction(row) {
  const date = transactionDate(row?.date);
  if (!date || !slug(row.coin_id) || !['buy', 'sell'].includes(row.type)) return null;
  return {
    transactionDate: date, coinId: row.coin_id, type: row.type, sourceDocumentUrl: sourceDocument(row.source_url),
    holdingNetChange: number(row.holding_net_change), transactionValueUsd: number(row.transaction_value_usd),
    holdingBalance: number(row.holding_balance), averageEntryValueUsd: number(row.average_entry_value_usd),
  };
}

function normalizeTransactions(data, { coinId, fromDate, toDate, limit }) {
  if (!Array.isArray(data?.transactions)) throw invalidResponse();
  const sample = data.transactions.slice(0, limit);
  const valid = sample.map(normalizeTransaction).filter(Boolean).filter((row) => !coinId || row.coinId === coinId);
  if (sample.length && !valid.length) throw invalidResponse();
  const sorted = valid.sort((a, b) => b.transactionDate.localeCompare(a.transactionDate));
  const newestTransactionDate = sorted[0]?.transactionDate ?? null;
  const oldestTransactionDate = sorted.at(-1)?.transactionDate ?? null;
  const invalidRows = sample.length - valid.length;
  const entries = sorted.filter(({ transactionDate }) =>
    (!fromDate || transactionDate >= fromDate) && (!toDate || transactionDate <= toDate));
  const hasMore = data.transactions.length > limit ? true : sample.length === limit ? null : false;
  return {
    page: 1, limit, hasMore, invalidRows,
    observedPage: { newestTransactionDate, oldestTransactionDate, rows: sample.length },
    rangeMayBeIncomplete: invalidRows > 0 || (hasMore !== false && (!fromDate || !oldestTransactionDate || fromDate <= oldestTransactionDate)),
    entries,
  };
}

function normalizeHoldings(data, { entityId, coinId, limit }) {
  if (data?.id !== entityId || !Array.isArray(data.holdings)) throw invalidResponse();
  const valid = data.holdings.filter((row) => slug(row?.coin_id));
  if (data.holdings.length && !valid.length) throw invalidResponse();
  const matching = valid.filter((row) => !coinId || row.coin_id === coinId);
  return {
    entity: { id: entityId, name: text(data.name), type: text(data.type), symbol: text(data.symbol), country: text(data.country) },
    entityTotalValueUsd: number(data.total_treasury_value_usd),
    totalMatchingHoldings: matching.length,
    truncated: matching.length > limit,
    invalidRows: data.holdings.length - valid.length,
    entries: matching.slice(0, limit).map((row) => ({
      coinId: row.coin_id, amount: number(row.amount), currentValueUsd: number(row.current_value_usd),
      totalEntryValueUsd: number(row.total_entry_value_usd), averageEntryValueUsd: number(row.average_entry_value_usd),
      holdingAmountChange: Object.fromEntries(CHANGE_WINDOWS.map((window) => [window, number(row.holding_amount_change?.[window])])),
    })),
  };
}

function provenance({ fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus } = {}) {
  return { fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus };
}

async function read(client, source, path, query, normalize) {
  const identity = { provider: 'coingecko', source };
  let meta;
  try {
    const result = await client.get(path, query, { toolId: TOOL_ID });
    meta = result.meta;
    const data = normalize(result.data);
    return { data, coverage: { ...identity, ...provenance(meta), status: data.invalidRows ? 'partial' : 'success' } };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return {
      error,
      data: null,
      coverage: {
        ...identity, ...provenance(meta ?? error.details), status: 'failed', error: error.code, message: error.message,
      },
    };
  }
}

const properties = {
  entityId: { type: 'string', minLength: 1, maxLength: 128, pattern: SLUG.source },
  coinId: { type: 'string', minLength: 1, maxLength: 128, pattern: SLUG.source },
  fromDate: { type: 'string', format: 'date', pattern: DATE.source },
  toDate: { type: 'string', format: 'date', pattern: DATE.source },
  limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
  includeHoldings: { type: 'boolean', default: true },
};

function prepare(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidArgument('Arguments must be a JSON object.');
  if (Object.keys(input).some((key) => !Object.hasOwn(properties, key))) throw invalidArgument('Arguments include an unsupported field.');
  const { entityId, coinId, limit = 20, includeHoldings = true } = input;
  if (!slug(entityId)) throw invalidArgument('Provide a valid CoinGecko entityId.');
  if (coinId !== undefined && !slug(coinId)) throw invalidArgument('Provide a valid CoinGecko coinId.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw invalidArgument('limit must be an integer between 1 and 50.');
  if (typeof includeHoldings !== 'boolean') throw invalidArgument('includeHoldings must be a boolean.');
  const fromDate = dateInput(input.fromDate, 'fromDate');
  const toDate = dateInput(input.toDate, 'toDate');
  if (fromDate && toDate && fromDate > toDate) throw invalidArgument('fromDate must be on or before toDate.');
  const path = `/public_treasury/${entityId}`;
  return async (client) => {
    const tasks = [read(client, 'transactions', `${path}/transaction_history`, {
      page: 1, per_page: limit, order: 'date_desc', ...(coinId && { coin_ids: coinId }),
    }, (data) => normalizeTransactions(data, { coinId, fromDate, toDate, limit }))];
    if (includeHoldings) {
      tasks.push(read(client, 'holdings', path, { holding_amount_change: CHANGE_WINDOWS.join(',') },
        (data) => normalizeHoldings(data, { entityId, coinId, limit })));
    }
    const results = await Promise.all(tasks);
    const coverage = results.map((entry) => entry.coverage);
    if (results.every(({ error }) => error)) {
      const { error } = results[0];
      throw new AppError(error.message, { code: error.code, status: error.status, details: { ...error.details, coverage } });
    }
    const [history, holdings] = results;
    const noData = !history.data?.entries.length && !holdings?.data?.entries.length;
    const status = coverage.some((entry) => entry.status !== 'success') ? 'partial' : noData ? 'no_data' : 'complete';
    return {
      status,
      data: {
        status, entityId, coinId: coinId ?? null, fromDate, toDate, holdingsRequested: includeHoldings,
        history: history.data, holdings: holdings?.data ?? null, coverage, attribution: ATTRIBUTION,
        notes: [
          'Transaction dates use CoinGecko’s transaction date field in UTC. Source documents may report separate disclosure and execution dates.',
          'Date filters apply to the first page of recent matching transactions. Older results may require later pages.',
          'Holdings and valuation are the provider’s current snapshot. Entity total value includes all reported coins.',
        ],
      },
      meta: { provider: 'coingecko', ...provenance(coverage.find((entry) => entry.status !== 'failed')) },
    };
  };
}

export const TREASURY_TOOLS = [{
  id: TOOL_ID,
  version: 1,
  name: 'Treasury Changes',
  description: 'Read reported crypto treasury buys and sells with source documents and optional current holdings for one CoinGecko entity.',
  tags: ['crypto', 'solana', 'treasury', 'public companies', 'holdings', 'disclosures', 'filings', 'bitcoin'],
  provider: 'cryptonode', sourceProviders: ['coingecko'],
  maxProviderCalls: 2,
  estimateProviderCalls: ({ includeHoldings }) => includeHoldings === false ? 1 : 2,
  examples: [{ entityId: 'strategy', coinId: 'bitcoin', limit: 10 }],
  endpoint: 'GET /public_treasury/{entityId}/transaction_history and optional /public_treasury/{entityId}',
  docsUrl: TRANSACTION_DOCS,
  sourceDocs: [TRANSACTION_DOCS, HOLDINGS_DOCS],
  required: ['entityId'],
  input: Object.fromEntries(Object.entries(properties).map(([name, { type }]) => [name, type])),
  inputSchema: { type: 'object', properties, required: ['entityId'], additionalProperties: false },
  prepare,
}];
