import { AppError } from '../errors.mjs';
import { SOLANA_SIGNATURE } from '../solana-client.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { addressOrNull, decimal, normalizeLiquidityEvent, normalizeTrade, readPage, sourceMetadata, summarizeSample } from './activity.mjs';
import { candleSource, loadCandles, parseTimestamp } from './market.mjs';

const TOOL_ID = 'cn.solana.pool_move_brief';
const HOUR_MS = 3_600_000;
const PAGE_SIZE = 50;
const SIGNATURE_LIMIT = 8;
const LIQUIDITY_HISTORY_FROM = Date.parse('2026-05-01T00:00:00Z');
const LIQUIDITY_DEXES = new Set(['pumpswap', 'meteora-damm-v2']);
const ATTRIBUTION = { label: 'Data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' };
const SOURCES = {
  pool: 'coingecko_pool',
  candles: 'coingecko_candles',
  trades: 'coingecko_trades',
  liquidity: 'coingecko_liquidity_events',
  signatures: 'solana_signature_statuses',
};
const PROPERTIES = {
  poolAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
  before: { type: 'string', format: 'date-time', description: 'RFC 3339 cutoff. The window ends on the hour at or before this cutoff.' },
  lookbackHours: { type: 'integer', minimum: 1, maximum: 24, default: 6 },
  includeLiquidity: { type: 'boolean', default: false },
  confirmTransactions: { type: 'boolean', default: false },
};

function prepareInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !Object.hasOwn(PROPERTIES, key))) {
    throw new AppError('Provide a JSON object containing only supported tool arguments.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  const { before, lookbackHours = 6, includeLiquidity = false, confirmTransactions = false } = input;
  const poolAddress = validateTokenAddress(input.poolAddress);
  const cutoff = parseTimestamp(before, 'before');
  if (!Number.isInteger(lookbackHours) || lookbackHours < 1 || lookbackHours > 24) {
    throw new AppError('lookbackHours must be a whole number between 1 and 24.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  if (typeof includeLiquidity !== 'boolean' || typeof confirmTransactions !== 'boolean') {
    throw new AppError('includeLiquidity and confirmTransactions must be booleans.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  const end = Math.floor(cutoff / HOUR_MS) * HOUR_MS;
  const start = end - lookbackHours * HOUR_MS;
  if (start < 0) throw new AppError('The observation window must start at or after the Unix epoch.', { code: 'INVALID_ARGUMENT', status: 400 });
  return { poolAddress, before: new Date(cutoff).toISOString(), start, end, lookbackHours, includeLiquidity, confirmTransactions };
}

function poolMint(relationship) {
  const id = relationship?.data?.id;
  const prefix = 'solana_';
  return typeof id === 'string' && id.startsWith(prefix) ? addressOrNull(id.slice(prefix.length)) : null;
}

function unexpected(message) {
  return new AppError(message, { code: 'COINGECKO_INVALID_RESPONSE', status: 502 });
}

function readPool(body, poolAddress) {
  if (body?.data === null) return { value: null, status: 'empty' };
  const { id, attributes, relationships } = body?.data ?? {};
  const baseTokenAddress = poolMint(relationships?.base_token);
  const quoteTokenAddress = poolMint(relationships?.quote_token);
  if (id !== `solana_${poolAddress}` || attributes?.address !== poolAddress
      || !baseTokenAddress || !quoteTokenAddress || baseTokenAddress === quoteTokenAddress) {
    throw unexpected('CoinGecko could not establish the requested Solana pool and its pair.');
  }
  const dex = relationships?.dex?.data?.id;
  return {
    value: {
      poolAddress, baseTokenAddress, quoteTokenAddress,
      name: typeof attributes.name === 'string' ? attributes.name : null,
      dex: typeof dex === 'string' && dex.length ? dex : null,
      reserveUsd: decimal(attributes.reserve_in_usd),
    },
  };
}

function readCandleWindow({ candles, scope }, pool, { start, end, lookbackHours }) {
  if (scope.baseTokenAddress !== pool.baseTokenAddress || scope.quoteTokenAddress !== pool.quoteTokenAddress) {
    throw unexpected('CoinGecko candles did not identify the same Solana pool pair.');
  }
  const entries = candles.filter(({ startAt }) => {
    const time = Date.parse(startAt);
    return time >= start && time % HOUR_MS === 0;
  }).reverse();
  const first = entries[0];
  const last = entries.at(-1);
  const startPriceUsd = Date.parse(first?.startAt) === start ? first.open : null;
  const endPriceUsd = Date.parse(last?.endAt) === end ? last.close : null;
  const change = startPriceUsd !== null && endPriceUsd !== null ? (endPriceUsd / startPriceUsd - 1) * 100 : null;
  const sampledVolume = entries.reduce((sum, item) => sum + item.volume, 0);
  return {
    value: {
      sourceId: SOURCES.candles, currency: 'usd', interval: '1h', entries, expectedCandles: lookbackHours,
      startPriceUsd, endPriceUsd, changePct: Number.isFinite(change) ? change : null,
      observedCandleVolume: entries.length && Number.isFinite(sampledVolume) ? sampledVolume : null,
    },
    status: entries.length === lookbackHours ? 'success' : entries.length > 0 ? 'partial' : 'empty',
    reason: entries.length === lookbackHours ? undefined : 'missing_closed_candles',
  };
}

function matchesPoolPair(event, pool, liquidity) {
  const { baseTokenAddress, quoteTokenAddress } = pool;
  if (liquidity) {
    return (!event.baseTokenAddress || event.baseTokenAddress === baseTokenAddress)
      && (!event.quoteTokenAddress || event.quoteTokenAddress === quoteTokenAddress);
  }
  const from = event.kind === 'buy' ? quoteTokenAddress : baseTokenAddress;
  const to = event.kind === 'buy' ? baseTokenAddress : quoteTokenAddress;
  return (!event.fromTokenAddress || event.fromTokenAddress === from) && (!event.toTokenAddress || event.toTokenAddress === to);
}

function readEventWindow(body, pool, { start, end }, liquidity = false) {
  const sourceId = liquidity ? SOURCES.liquidity : SOURCES.trades;
  const normalize = liquidity ? normalizeLiquidityEvent : normalizeTrade;
  const page = readPage(body, PAGE_SIZE, (row) => {
    const event = normalize(row);
    return event && matchesPoolPair(event, pool, liquidity) ? event : null;
  });
  const unique = new Map();
  let duplicateCount = 0;
  for (const event of page.entries) {
    const eventTime = Date.parse(event.observedAt);
    if (eventTime < start || eventTime >= end) continue;
    if (unique.has(event.id)) duplicateCount++;
    else unique.set(event.id, event);
  }
  const entries = [...unique.values()].sort((left, right) => left.observedAt.localeCompare(right.observedAt));
  const cursor = body.meta?.next_cursor;
  const explicitLastPage = cursor === null && page.hasMore === false;
  const coverageKnown = explicitLastPage && page.invalidRows === 0 && duplicateCount === 0;
  const pageCoverage = coverageKnown ? 'last_page' : page.hasMore === true ? 'additional_pages' : 'uncertain';
  return {
    value: {
      sourceId, entries, pageCoverage, examinedRows: Math.min(PAGE_SIZE, body.data.length), invalidRows: page.invalidRows,
      sample: summarizeSample({ entries }),
      ...(!liquidity ? { reportedAnomalousCount: entries.filter((event) => event.anomalous === true).length } : {}),
    },
    status: coverageKnown ? entries.length ? 'success' : 'empty' : 'partial',
    reason: coverageKnown ? undefined : 'bounded_page_or_unusable_rows',
  };
}

function skipped(sourceId, provider, reason, status = 'skipped') {
  return { value: null, coverage: { sourceId, provider, status, reason } };
}

async function readEvidence(sourceId, provider, request, normalize) {
  let meta;
  try {
    const response = await request();
    meta = response.meta;
    const { value, status = 'success', reason } = normalize(response.data);
    return { value, coverage: { sourceId, provider, status, reason, ...sourceMetadata(meta) } };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const missingPool = sourceId === SOURCES.pool && error.code === 'COINGECKO_NOT_FOUND';
    return {
      value: null,
      error: missingPool ? undefined : error,
      coverage: {
        sourceId, provider, status: missingPool ? 'empty' : 'failed', reason: error.code,
        ...sourceMetadata(meta ?? error.details),
      },
    };
  }
}

function readLiquidity(get, path, pool, policy) {
  if (!policy.includeLiquidity) return skipped(SOURCES.liquidity, 'coingecko', 'not_requested');
  if (!LIQUIDITY_DEXES.has(pool.dex)) return skipped(SOURCES.liquidity, 'coingecko', 'unsupported_or_unknown_dex', 'unsupported');
  if (policy.start < LIQUIDITY_HISTORY_FROM) return skipped(SOURCES.liquidity, 'coingecko', 'outside_source_history', 'unsupported');
  return readEvidence(SOURCES.liquidity, 'coingecko', () => get(`${path}/liquidity_events`, { per_page: PAGE_SIZE }),
    (response) => readEventWindow(response, pool, policy, true));
}

function readSignatures(client, trades, liquidity, policy) {
  if (!policy.confirmTransactions) return skipped(SOURCES.signatures, 'solana', 'not_requested');
  const observations = [...(trades?.entries ?? []), ...(liquidity?.entries ?? [])];
  const signatures = [...new Set(observations
    .sort((left, right) => right.observedAt.localeCompare(left.observedAt))
    .map(({ signature }) => signature).filter((signature) => SOLANA_SIGNATURE.test(signature ?? '')))];
  const selected = signatures.slice(0, SIGNATURE_LIMIT);
  if (!selected.length) return skipped(SOURCES.signatures, 'solana', 'no_usable_signatures');
  return readEvidence(SOURCES.signatures, 'solana', () => {
    if (!client.solana?.getSignatureStatuses) {
      throw new AppError('Solana RPC signature confirmation is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
    }
    return client.solana.getSignatureStatuses(selected, { toolId: TOOL_ID });
  }, ({ contextSlot, statuses }) => {
    const unfinalized = statuses.some(({ confirmationStatus }) => confirmationStatus !== 'finalized');
    const sampled = selected.length < signatures.length;
    return {
      value: {
        sourceId: SOURCES.signatures, contextSlot, sampled, eligibleSignatures: signatures.length,
        statuses: statuses.map((item) => ({ ...item, transactionUrl: `https://explorer.solana.com/tx/${item.signature}` })),
      },
      status: unfinalized || sampled ? 'partial' : 'success',
      reason: unfinalized ? 'finality_unavailable_for_some_signatures' : sampled ? 'signature_sample_limit' : undefined,
    };
  });
}

function finish(policy, [pool, candles, trades, liquidity, signatures]) {
  const sources = [pool, candles, trades, liquidity, signatures];
  const coverage = sources.map(({ coverage: item }) => item);
  const hasEvidence = [candles.value, trades.value, liquidity.value].some((value) => value?.entries.length > 0);
  const failure = sources.find(({ error }) => error)?.error;
  if (!hasEvidence && failure) {
    throw new AppError(failure.message, { code: failure.code, status: failure.status, details: { ...failure.details, coverage } });
  }
  const incomplete = coverage.some(({ status, reason }) => ['failed', 'partial', 'unsupported'].includes(status)
    || reason === 'missing_closed_candles' || reason === 'no_usable_signatures');
  const status = !hasEvidence ? 'no_data' : incomplete ? 'partial' : 'complete';
  return {
    status,
    data: {
      network: 'solana', poolAddress: policy.poolAddress, status,
      window: { requestedBefore: policy.before, startInclusive: new Date(policy.start).toISOString(), endExclusive: new Date(policy.end).toISOString() },
      pool: pool.value && { ...pool.value, sourceId: SOURCES.pool, reserveFetchedAt: pool.coverage.fetchedAt ?? null },
      candles: candles.value, trades: trades.value, liquidity: liquidity.value, transactionStatuses: signatures.value,
      coverage, attribution: ATTRIBUTION,
      notes: [
        'Price change compares the first observed candle open and last observed candle close only when both touch the requested window boundaries.',
        'Counts and volumes describe returned observations. The reserve snapshot is from the fetch time.',
        'CoinGecko classifies the events and Solana RPC observes transaction status and slot. Assigning a cause requires independent evidence.',
      ],
    },
    meta: { provider: 'cryptonode', fetchedAt: new Date().toISOString() },
  };
}

async function runPoolMove(policy, client) {
  const path = `/onchain/networks/solana/pools/${policy.poolAddress}`;
  const get = (route, query) => client.get(route, query, { toolId: TOOL_ID });
  const pool = await readEvidence(SOURCES.pool, 'coingecko', () => get(path, {}), (body) => readPool(body, policy.poolAddress));
  if (!pool.value) {
    return finish(policy, [pool,
      skipped(SOURCES.candles, 'coingecko', 'pool_unavailable'),
      skipped(SOURCES.trades, 'coingecko', 'pool_unavailable'),
      skipped(SOURCES.liquidity, 'coingecko', policy.includeLiquidity ? 'pool_unavailable' : 'not_requested'),
      skipped(SOURCES.signatures, 'solana', policy.confirmTransactions ? 'pool_unavailable' : 'not_requested'),
    ]);
  }

  const source = candleSource({ poolAddress: policy.poolAddress });
  const query = {
    from: new Date(policy.start).toISOString().slice(0, 16), to: new Date(policy.end).toISOString().slice(0, 16),
    per_page: PAGE_SIZE, token: 'base', include_anomalous: true,
  };
  const [candles, trades, liquidity] = await Promise.all([
    readEvidence(SOURCES.candles, 'coingecko', async () => {
      const result = await loadCandles(client, TOOL_ID, source, '1h', policy.end, policy.lookbackHours);
      return { data: result, meta: result.meta };
    }, (body) => readCandleWindow(body, pool.value, policy)),
    readEvidence(SOURCES.trades, 'coingecko', () => get(`${path}/trades/range`, query), (body) => readEventWindow(body, pool.value, policy)),
    readLiquidity(get, path, pool.value, policy),
  ]);
  const signatures = await readSignatures(client, trades.value, liquidity.value, policy);
  return finish(policy, [pool, candles, trades, liquidity, signatures]);
}

export const POOL_MOVE_TOOLS = [{
  id: TOOL_ID,
  name: 'Solana Pool Move Brief',
  description: 'Explain observed price and trade activity for one Solana pool in a closed hourly window with optional supported liquidity events and onchain transaction statuses.',
  tags: ['solana', 'pool', 'price move', 'candles', 'liquidity', 'trades', 'evidence', 'why it moved'],
  provider: 'cryptonode',
  sourceProviders: ['coingecko', 'solana'],
  requiredSourceProviders: ['coingecko'],
  sourceSelection: true,
  maxProviderCalls: 5,
  required: ['poolAddress', 'before'],
  input: { poolAddress: 'Solana pool address', before: 'RFC 3339 cutoff', lookbackHours: '1–24 hours (default 6)', includeLiquidity: 'boolean (default false)', confirmTransactions: 'boolean (default false)' },
  inputSchema: { type: 'object', properties: PROPERTIES, required: ['poolAddress', 'before'], additionalProperties: false },
  examples: [{ poolAddress: 'BW6QDjTJVoAZ54niFH7Wr7fcKBWcx6VHpmESXJ8FguUp', before: '2026-12-05T18:00:00Z', lookbackHours: 6, includeLiquidity: true }],
  endpoint: 'POST /v1/execute',
  docsUrl: 'https://docs.coingecko.com/reference/pool-trades-contract-address-range',
  estimateProviderCalls(input) {
    const { includeLiquidity, confirmTransactions } = prepareInput(input);
    return 3 + Number(includeLiquidity) + Number(confirmTransactions);
  },
  providerRequirements(input) {
    const { confirmTransactions } = prepareInput(input);
    return { mode: 'all', providers: confirmTransactions ? ['coingecko', 'solana'] : ['coingecko'] };
  },
  prepare(input) {
    const policy = prepareInput(input);
    return (client) => runPoolMove(policy, client);
  },
}];
