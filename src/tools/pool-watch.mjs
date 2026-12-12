import { createHash } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { prepareSolanaPoolScout, runSolanaPoolScout, SCOUT_MAX_CANDIDATES } from '../workflows/solana-pool-scout.mjs';
import { POOL_FILTER_SCHEMA } from './pool-policy.mjs';

export const SURVIVAL_CHECKPOINT_DAYS = Object.freeze([7, 30]);
export const CHECKPOINT_GRACE_HOURS = 24;

const WATCH_ID = 'cn.solana.pool_watch';
const SURVIVAL_ID = 'cn.solana.launchpad_survival';
const NETWORK = 'solana';
const WATCH_ID_PATTERN = '^[0-9a-f]{64}$';
const WATCH_ID_REGEX = new RegExp(WATCH_ID_PATTERN);
const DISCOVERY_DOCS = 'https://docs.coingecko.com/reference/pools-megafilter';
const RESERVES_DOCS = 'https://docs.coingecko.com/reference/pools-addresses';
const ATTRIBUTION = { label: 'Market data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' };
const REFRESH_LIMIT = 20;
const EXAMPLE_LIMIT = 5;
const DAY_MS = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

const WATCH_ID_SCHEMA = { type: 'string', pattern: WATCH_ID_PATTERN };
const DISCOVERY_PROPERTIES = {
  ...POOL_FILTER_SCHEMA,
  limit: { type: 'integer', minimum: 1, maximum: SCOUT_MAX_CANDIDATES, default: SCOUT_MAX_CANDIDATES },
};
const RESERVE_THRESHOLD_SCHEMA = { type: 'integer', minimum: 1, maximum: 100_000_000 };
const ALERTS_SCHEMA = {
  type: 'object',
  description: 'Optional thresholds evaluated against checkpoints recorded by this refresh.',
  properties: {
    minReserveUsd: { ...RESERVE_THRESHOLD_SCHEMA, description: 'Alert when a recorded reserve is below this USD value.' },
    maxReserveDropPct: { type: 'number', exclusiveMinimum: 0, maximum: 100, description: 'Alert when a recorded reserve has fallen by at least this percentage from first sighting.' },
  },
  minProperties: 1,
  additionalProperties: false,
};

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function unexpected(message, details) {
  return new AppError(message, { code: 'COINGECKO_INVALID_RESPONSE', status: 502, details });
}

function ensureFields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    throw invalid('Supply only the fields supported by this pool watch action.');
  }
}

function requireWatchId(watchId) {
  if (typeof watchId !== 'string' || !WATCH_ID_REGEX.test(watchId)) {
    throw invalid('watchId must be the lowercase ID returned by pool watch discovery.');
  }
  return watchId;
}

function ownerHistory(client) {
  if (!client.poolWatch) {
    throw new AppError('Pool observation history is unavailable.', { code: 'POOL_WATCH_NOT_CONFIGURED', status: 503 });
  }
  return client.poolWatch;
}

function observedAt(evidence) {
  const time = Date.parse(evidence?.fetchedAt);
  if (!Number.isFinite(time)) throw unexpected('CoinGecko observation has no usable fetch time.', evidence);
  return time;
}

function outcome(status, generatedAt, data) {
  return {
    status,
    data: { network: NETWORK, status, generatedAt, ...data },
    meta: { provider: 'cryptonode', fetchedAt: generatedAt, attribution: ATTRIBUTION },
  };
}

async function discover(input, client) {
  const store = ownerHistory(client);
  const report = await runSolanaPoolScout(input, client);
  const { candidates, coverage, policy, scannedPoolCount, caveats, generatedAt } = report;
  const common = { action: 'discover', policy, candidates, coverage, scannedPoolCount, caveats };
  if (report.status === 'failed') return outcome('failed', generatedAt, common);
  const watchId = createHash('sha256').update(JSON.stringify({ version: 1, network: NETWORK, ...policy })).digest('hex');
  const history = store.recordDiscovery(watchId, policy, candidates, {
    observedAtMs: observedAt(coverage[0]), requestId: coverage[0].requestId,
  });
  const status = !candidates.length ? 'no_data' : report.status === 'partial' || history.untracked.length ? 'partial' : 'complete';
  return outcome(status, generatedAt, { ...common, watchId, ...history });
}

function reserveFrom(row) {
  const value = row?.attributes?.reserve_in_usd;
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))) return null;
  const reserve = Number(value);
  return Number.isFinite(reserve) && reserve >= 0 ? reserve : null;
}

function poolReserves(rows, addresses) {
  const requested = new Set(addresses);
  const result = new Map();
  const conflicting = new Set();
  for (const row of rows) {
    const address = row?.attributes?.address;
    if (!requested.has(address) || row.id !== `${NETWORK}_${address}`) continue;
    const reserve = reserveFrom(row);
    if (reserve === null) continue;
    if (result.has(address) && result.get(address) !== reserve) conflicting.add(address);
    result.set(address, reserve);
  }
  for (const address of conflicting) result.delete(address);
  return result;
}

function parseAlerts(alerts) {
  if (alerts === undefined) return null;
  if (!alerts || typeof alerts !== 'object' || Array.isArray(alerts) || !Object.keys(alerts).length
    || Object.keys(alerts).some((key) => !['minReserveUsd', 'maxReserveDropPct'].includes(key))) {
    throw invalid('alerts must contain minReserveUsd, maxReserveDropPct, or both.');
  }
  const { minReserveUsd, maxReserveDropPct } = alerts;
  if (minReserveUsd !== undefined && (!Number.isInteger(minReserveUsd)
    || minReserveUsd < RESERVE_THRESHOLD_SCHEMA.minimum || minReserveUsd > RESERVE_THRESHOLD_SCHEMA.maximum)) {
    throw invalid('alerts.minReserveUsd must be an integer from 1 to 100,000,000.');
  }
  if (maxReserveDropPct !== undefined && (typeof maxReserveDropPct !== 'number' || !Number.isFinite(maxReserveDropPct)
    || maxReserveDropPct <= 0 || maxReserveDropPct > 100)) {
    throw invalid('alerts.maxReserveDropPct must be a number greater than 0 and at most 100.');
  }
  return { ...(minReserveUsd !== undefined && { minReserveUsd }), ...(maxReserveDropPct !== undefined && { maxReserveDropPct }) };
}

function evaluateAlerts(policy, checkpoints, pools) {
  const firstSeen = new Map(pools.map((pool) => [pool.poolAddress, pool]));
  const recorded = checkpoints.filter(({ status }) => status === 'recorded');
  const triggered = [];
  for (const checkpoint of recorded) {
    const pool = firstSeen.get(checkpoint.poolAddress);
    const firstReserveUsd = Number.isFinite(pool?.firstReserveUsd) ? pool.firstReserveUsd : null;
    const reserveDropPct = firstReserveUsd > 0
      ? Number((100 * (firstReserveUsd - checkpoint.reserveUsd) / firstReserveUsd).toFixed(2))
      : null;
    const base = {
      poolAddress: checkpoint.poolAddress, checkpointDays: checkpoint.checkpointDays, observedAt: checkpoint.observedAt,
      reserveUsd: checkpoint.reserveUsd, firstReserveUsd, reserveDropPct,
    };
    if (policy.minReserveUsd !== undefined && checkpoint.reserveUsd < policy.minReserveUsd) {
      triggered.push({ kind: 'reserve_below_minimum', threshold: policy.minReserveUsd, ...base });
    }
    if (policy.maxReserveDropPct !== undefined && reserveDropPct !== null && reserveDropPct >= policy.maxReserveDropPct) {
      triggered.push({ kind: 'reserve_drop', threshold: policy.maxReserveDropPct, ...base });
    }
  }
  return {
    policy, evaluatedCheckpoints: recorded.length, triggeredCount: triggered.length, triggered,
    basis: 'Thresholds are evaluated only for checkpoints recorded by this refresh. Drop is measured from the reserve at first sighting in this watch.',
  };
}

async function refresh(watchId, client, alertPolicy = null) {
  const store = ownerHistory(client);
  const due = store.due(watchId);
  const requested = due.slice(0, REFRESH_LIMIT);
  const generatedAt = store.now().toISOString();
  const plan = { due: due.length, attemptedCheckpoints: requested.length, deferred: due.length - requested.length, maxCheckpointsPerCall: REFRESH_LIMIT };
  if (!requested.length) {
    const alerts = alertPolicy ? evaluateAlerts(alertPolicy, [], []) : undefined;
    return outcome('no_data', generatedAt, { action: 'refresh', watchId, plan, checkpoints: [], changes: [], coverage: [], ...(alerts && { alerts }) });
  }
  const addresses = requested.map(({ poolAddress }) => poolAddress);
  const path = `/onchain/networks/${NETWORK}/pools/multi/${addresses.map(encodeURIComponent).join(',')}`;
  const { data, meta } = await client.get(path, {}, { toolId: WATCH_ID });
  if (!Array.isArray(data?.data)) throw unexpected('CoinGecko returned an unexpected pool batch response.', meta);
  const evidence = {
    provider: 'coingecko', endpoint: RESERVES_DOCS, requestId: meta?.requestId,
    fetchedAt: meta?.fetchedAt, sourceUrl: meta?.sourceUrl, observedAtMs: observedAt(meta),
  };
  const reserves = poolReserves(data.data, addresses);
  const checkpoints = store.recordCheckpoints(watchId, requested, reserves, evidence);
  const changes = checkpoints.filter(({ status }) => status === 'recorded').map((checkpoint) => ({ kind: 'checkpoint_observed', ...checkpoint }));
  const unknown = checkpoints.filter(({ status }) => status === 'unavailable' || status === 'outside_checkpoint_window').length;
  const status = !changes.length ? 'no_data' : unknown || plan.deferred ? 'partial' : 'complete';
  const alerts = alertPolicy ? evaluateAlerts(alertPolicy, checkpoints, store.report(watchId).pools) : undefined;
  return outcome(status, evidence.fetchedAt, {
    action: 'refresh', watchId, plan, checkpoints, changes, coverage: [{ ...evidence, unknown }], ...(alerts && { alerts }),
  });
}

function prepareWatch(input = {}) {
  ensureFields(input, ['action', 'watchId', 'alerts', ...Object.keys(DISCOVERY_PROPERTIES)]);
  const { action = 'discover', ...args } = input;
  if (action === 'discover') {
    ensureFields(args, Object.keys(DISCOVERY_PROPERTIES));
    const scout = prepareSolanaPoolScout({ ...args, enrich: false });
    return (client) => discover(scout, client);
  }
  if (action === 'refresh') {
    ensureFields(args, ['watchId', 'alerts']);
    const watchId = requireWatchId(args.watchId);
    const alertPolicy = parseAlerts(args.alerts);
    return (client) => refresh(watchId, client, alertPolicy);
  }
  throw invalid('action must be discover or refresh.');
}

function sample(pool, checkpoint) {
  return {
    poolAddress: pool.poolAddress,
    coinGeckoPoolCreatedAt: iso(pool.createdAtMs),
    firstSeenAt: iso(pool.firstSeenMs),
    firstReserveUsd: pool.firstReserveUsd,
    firstRequestId: pool.firstRequestId,
    observedAt: checkpoint ? iso(checkpoint.observedAtMs) : null,
    reserveUsd: checkpoint?.reserveUsd ?? null,
    requestId: checkpoint?.requestId ?? null,
  };
}

function checkpointSummary(pools, days, asOfMs, threshold) {
  const counts = { aboveThreshold: 0, belowThreshold: 0, unknown: 0, awaitingObservation: 0, notYetDue: 0 };
  const examples = { aboveThreshold: [], belowThreshold: [], unknown: [] };
  for (const pool of pools) {
    const target = pool.createdAtMs + days * DAY_MS;
    const checkpoint = pool.checkpoints.get(days);
    let category;
    if (checkpoint) category = checkpoint.reserveUsd >= threshold ? 'aboveThreshold' : 'belowThreshold';
    else if (asOfMs < target) category = 'notYetDue';
    else if (asOfMs < target + CHECKPOINT_GRACE_HOURS * 3_600_000) category = 'awaitingObservation';
    else category = 'unknown';
    counts[category]++;
    if (examples[category]?.length < EXAMPLE_LIMIT) examples[category].push(sample(pool, checkpoint));
  }
  const observed = counts.aboveThreshold + counts.belowThreshold;
  const reached = pools.length - counts.notYetDue;
  return {
    days, ...counts, reached, observed,
    observedCoveragePct: reached ? Number((100 * observed / reached).toFixed(2)) : null,
    aboveThresholdAmongObservedPct: observed ? Number((100 * counts.aboveThreshold / observed).toFixed(2)) : null,
    examples,
  };
}

function prepareSurvival(input) {
  ensureFields(input, ['watchId', 'minimumReserveUsd']);
  const watchId = requireWatchId(input.watchId);
  const { minimumReserveUsd } = input;
  if (minimumReserveUsd !== undefined && (!Number.isInteger(minimumReserveUsd)
    || minimumReserveUsd < RESERVE_THRESHOLD_SCHEMA.minimum || minimumReserveUsd > RESERVE_THRESHOLD_SCHEMA.maximum)) {
    throw invalid('minimumReserveUsd must be an integer from 1 to 100,000,000.');
  }

  return async (client) => {
    const { policy, pools, nowMs, cutoffMs } = ownerHistory(client).report(watchId);
    const threshold = minimumReserveUsd ?? policy.minLiquidityUsd;
    const checkpoints = SURVIVAL_CHECKPOINT_DAYS.map((days) => checkpointSummary(pools, days, nowMs, threshold));
    const observed = checkpoints.some((checkpoint) => checkpoint.observed > 0);
    const partial = checkpoints.some((checkpoint) => checkpoint.unknown || checkpoint.awaitingObservation || checkpoint.notYetDue);
    const status = !observed ? 'no_data' : partial ? 'partial' : 'complete';
    return outcome(status, iso(nowMs), {
      watchId, policy, minimumReserveUsd: threshold,
      cohort: { poolCount: pools.length, membership: 'first_observed_in_this_watch', oldestRetainedFirstSeen: iso(cutoffMs) },
      checkpointPolicy: { ageBasis: 'coingecko_reported_pool_creation_time', observationWindowHours: CHECKPOINT_GRACE_HOURS },
      checkpoints,
      caveats: [
        'The cohort is limited to pools discovered by this watch and its retention window.',
        'The clock starts at CoinGecko’s reported pool creation time.',
        'Reserve values are CoinGecko snapshots fetched at or after the named age within the observation window.',
        'Missing observations remain unknown. Survival percentages use observed pools as their denominator.',
        'A pool can have different coverage and results for each checkpoint.',
      ],
      sources: [{ provider: 'coingecko', endpoint: DISCOVERY_DOCS }, { provider: 'coingecko', endpoint: RESERVES_DOCS }],
    });
  };
}

export const POOL_WATCH_TOOLS = [
  {
    id: WATCH_ID,
    name: 'Solana Pool Watch',
    description: 'Discover recent Solana pools or refresh reserves for eligible 7-day and 30-day checkpoints. Returns deduplicated watch changes and optional reserve alerts.',
    tags: ['solana', 'pool', 'watch', 'monitor', 'launch', 'cohort', 'liquidity', 'alert', 'threshold', 'rug'],
    provider: 'cryptonode',
    sourceProviders: ['coingecko'],
    requiredCapability: 'poolWatch',
    maxProviderCalls: 1,
    endpoint: 'POST /v1/execute',
    required: [],
    input: { action: 'discover (default) or refresh', watchId: 'required for refresh', alerts: 'optional refresh thresholds: minReserveUsd and/or maxReserveDropPct', ...Object.fromEntries(Object.keys(DISCOVERY_PROPERTIES).map((name) => [name, 'optional discovery filter'])) },
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['discover', 'refresh'], default: 'discover' }, watchId: WATCH_ID_SCHEMA, alerts: ALERTS_SCHEMA, ...DISCOVERY_PROPERTIES },
      required: [], additionalProperties: false,
      if: { properties: { action: { const: 'refresh' } }, required: ['action'] },
      then: { required: ['watchId'], properties: Object.fromEntries(Object.keys(DISCOVERY_PROPERTIES).map((name) => [name, false])) },
      else: { properties: { watchId: false, alerts: false } },
    },
    docsUrl: DISCOVERY_DOCS,
    prepare: prepareWatch,
  },
  {
    id: SURVIVAL_ID,
    name: 'Solana Launchpad Survival',
    description: 'Report observed 7-day and 30-day reserve survival for a customer’s pool watch, with pending and unknown coverage kept visible.',
    tags: ['solana', 'launchpad', 'survival', 'pool', 'watch', 'historical', 'cohort', 'liquidity', 'analytics'],
    provider: 'cryptonode',
    sourceProviders: ['coingecko'],
    requiredCapability: 'poolWatch',
    maxProviderCalls: 0,
    endpoint: 'POST /v1/execute',
    required: ['watchId'],
    input: { watchId: 'watch ID from pool discovery', minimumReserveUsd: 'optional integer, defaults to watch minimum liquidity' },
    inputSchema: {
      type: 'object', properties: { watchId: WATCH_ID_SCHEMA, minimumReserveUsd: RESERVE_THRESHOLD_SCHEMA },
      required: ['watchId'], additionalProperties: false,
    },
    docsUrl: RESERVES_DOCS,
    prepare: prepareSurvival,
  },
];
