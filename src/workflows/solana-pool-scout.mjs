import { AppError } from '../errors.mjs';
import { POOL_MEGAFILTER_SORT, validatePoolMegafilterArgs } from '../tools/pool-policy.mjs';
import { boundedInteger, validateTokenAddress } from '../validation.mjs';

const NETWORK = 'solana';
const POOL_TOOL = 'cg.onchain.pool_megafilter';
const TOKEN_TOOL = 'cg.onchain.token_info';
export const SCOUT_MAX_CANDIDATES = 5;

async function readSource(id, toolId, args, read, client) {
  const source = { id, source: 'CoinGecko', toolId };
  try {
    const { executeTool } = await import('../registry.mjs');
    const { data, meta } = await executeTool(toolId, args, client);
    const value = read(data);
    const { provider, fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus } = meta;
    const coverage = { ...source, provider, fetchedAt, requestId, sourceUrl, latencyMs, upstreamStatus };
    if (value === null) {
      return {
        value,
        coverage: {
          ...coverage,
          status: 'failed',
          error: 'COINGECKO_SOURCE_DATA_MISSING',
          message: 'CoinGecko returned no usable records for the requested source.',
        },
      };
    }
    return { value, coverage: { ...coverage, status: 'success' } };
  } catch (error) {
    return {
      value: null,
      coverage: {
        ...source,
        status: 'failed',
        error: error instanceof AppError ? error.code : 'UPSTREAM_ERROR',
        message: error instanceof AppError ? error.message : 'Data source unavailable.',
        provider: error?.details?.provider,
        requestId: error?.details?.requestId,
        fetchedAt: error?.details?.fetchedAt,
        latencyMs: error?.details?.latencyMs,
        sourceUrl: error?.details?.sourceUrl,
        upstreamStatus: error?.details?.upstreamStatus,
      },
    };
  }
}

function numberOrNull(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function addressOrNull(value) {
  try {
    return validateTokenAddress(value, NETWORK);
  } catch {
    return null;
  }
}

function tokenFromRelationship(relationship, included) {
  const id = relationship?.data?.id;
  const prefix = `${NETWORK}_`;
  const address = typeof id === 'string' && id.startsWith(prefix) ? addressOrNull(id.slice(prefix.length)) : null;
  if (!address) return null;
  const token = included.get(id);
  return { address, symbol: typeof token?.symbol === 'string' ? token.symbol : null };
}

function totalTransactions(transactions) {
  const { buys, sells } = transactions ?? {};
  if (!Number.isSafeInteger(buys) || buys < 0 || !Number.isSafeInteger(sells) || sells < 0) return null;
  const total = buys + sells;
  return Number.isSafeInteger(total) ? total : null;
}

// Megafilter windows overlap. Compare five minutes with the preceding 55,
// normalized to the same duration. Never extrapolate a newly opened pool.
function activityWindow(attributes, ageHours) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const volume = key => {
    const value = numberOrNull(attributes.volume_usd?.[key]);
    return value !== null && value >= 0 ? value : null;
  };
  const tx = attributes.transactions?.m5;
  const volume5mUsd = volume('m5');
  const volume1hUsd = volume('h1');
  const previous = volume1hUsd !== null && volume5mUsd !== null ? volume1hUsd - volume5mUsd : null;
  const pace = ageHours >= 1 && previous > 0 ? 11 * volume5mUsd / previous : null;
  return {
    volume5mUsd, volume1hUsd,
    volumePace: Number.isFinite(pace) ? Number(pace.toFixed(2)) : null,
    priceChange5mPct: numberOrNull(attributes.price_change_percentage?.m5),
    buys5m: count(tx?.buys), sells5m: count(tx?.sells),
    buyers5m: count(tx?.buyers), sellers5m: count(tx?.sellers), traders5m: count(tx?.unique_traders),
  };
}

function readPool(pool, included, fetchedAtMs, withActivity) {
  const attributes = pool?.attributes ?? {};
  const relationships = pool?.relationships ?? {};
  const address = addressOrNull(attributes.address);
  const network = relationships.network?.data?.id ?? (pool?.id === `${NETWORK}_${address}` ? NETWORK : null);
  const createdAtMs = typeof attributes.pool_created_at === 'string' ? Date.parse(attributes.pool_created_at) : NaN;
  const ageHours = (fetchedAtMs - createdAtMs) / 3_600_000;
  const liquidityUsd = numberOrNull(attributes.reserve_in_usd);
  if (network !== NETWORK || !address || !Number.isFinite(ageHours) || ageHours < 0 || liquidityUsd === null || liquidityUsd < 0) {
    return null;
  }
  const dexId = relationships.dex?.data?.id;
  const volume24hUsd = numberOrNull(attributes.volume_usd?.h24);
  return {
    address,
    name: typeof attributes.name === 'string' ? attributes.name : null,
    dex: included.get(dexId)?.name ?? dexId ?? null,
    dexId: typeof dexId === 'string' ? dexId : null,
    createdAt: new Date(createdAtMs).toISOString(),
    ageHours,
    liquidityUsd,
    volume24hUsd: volume24hUsd !== null && volume24hUsd >= 0 ? volume24hUsd : null,
    transactions24h: totalTransactions(attributes.transactions?.h24),
    ...(withActivity && { activity: activityWindow(attributes, ageHours) }),
    baseToken: tokenFromRelationship(relationships.base_token, included),
    quoteToken: tokenFromRelationship(relationships.quote_token, included),
  };
}

function addSecuritySignals(pool, tokenSource) {
  const token = tokenSource?.value;
  const mintAuthority = ['yes', 'no'].includes(token?.mint_authority) ? token.mint_authority : null;
  const freezeAuthority = ['yes', 'no'].includes(token?.freeze_authority) ? token.freeze_authority : null;
  const top10 = numberOrNull(token?.holders?.distribution_percentage?.top_10);
  const top10HolderPct = top10 !== null && top10 >= 0 && top10 <= 100 ? top10 : null;
  const observations = [];
  if (mintAuthority === 'yes') observations.push('CoinGecko reports an active mint authority for the base token.');
  if (freezeAuthority === 'yes') observations.push('CoinGecko reports an active freeze authority for the base token.');
  if (top10HolderPct !== null) observations.push(`The top 10 base-token holders account for ${top10HolderPct}% of reported supply.`);
  if (mintAuthority === null || freezeAuthority === null || top10HolderPct === null) {
    observations.push('Some base-token authority or holder data is unavailable.');
  }
  return {
    ...pool,
    ageHours: Number(pool.ageHours.toFixed(2)),
    securitySignals: { mintAuthority, freezeAuthority, top10HolderPct },
    observations,
    sourceIds: tokenSource ? ['pools', tokenSource.coverage.id] : ['pools'],
  };
}

export function prepareSolanaPoolScout({ limit = SCOUT_MAX_CANDIDATES, enrich = true, ...filters } = {}) {
  if (!Number.isInteger(limit)) throw new AppError('limit must be an integer.', { code: 'INVALID_ARGUMENT', status: 400 });
  if (typeof enrich !== 'boolean') throw new AppError('enrich must be a boolean.', { code: 'INVALID_ARGUMENT', status: 400 });
  return {
    ...validatePoolMegafilterArgs(filters, NETWORK),
    limit: boundedInteger(limit, { name: 'limit', max: SCOUT_MAX_CANDIDATES }),
    enrich,
  };
}

function matchesOptionalFilters(pool, policy) {
  return (policy.minVolume24hUsd === undefined || (pool.volume24hUsd !== null && pool.volume24hUsd >= policy.minVolume24hUsd))
    && (policy.dexId === undefined || pool.dexId === policy.dexId)
    && (policy.quoteMint === undefined || pool.quoteToken?.address === policy.quoteMint);
}

function isMissingFilterData(pool, policy) {
  return (policy.minVolume24hUsd !== undefined && pool.volume24hUsd === null)
    || (policy.dexId !== undefined && pool.dexId === null)
    || (policy.quoteMint !== undefined && !pool.quoteToken);
}

// Apply the requested lens to the whole page before spending any per-token calls.
export const POOL_FOCUS = Object.freeze({
  traders5m: pool => pool.activity.traders5m,
  volume5m: pool => pool.activity.volume5mUsd,
  pace: pool => pool.activity.volumePace,
  liquidity: pool => pool.liquidityUsd,
  newest: pool => -pool.ageHours,
});

export async function runSolanaPoolScout(input, client, { withActivity = false, focus } = {}) {
  const { limit, enrich, ...filters } = prepareSolanaPoolScout(input);
  const sort = !focus ? POOL_MEGAFILTER_SORT : focus === 'newest' ? 'pool_created_at_desc'
    : focus === 'liquidity' ? 'reserve_in_usd_desc' : 'm5_trending';
  const policy = { ...filters, ...(focus && { focus }), limit, enrich, page: 1, sort };
  const poolSource = await readSource(
    'pools',
    POOL_TOOL,
    { network: NETWORK, ...filters, sort },
    (response) => Array.isArray(response?.data) ? response : null,
    client,
  );
  const caveats = [
    'Pool discovery checks the first CoinGecko Megafilter page (up to 20 rows). Rank describes this sample.',
  ];
  if (enrich) caveats.push('Token security fields describe the base side of the pair as designated by CoinGecko. Holder distribution includes all wallet types.');
  const report = {
    workflow: 'solana_pool_scout',
    network: NETWORK,
    policy,
    caveats,
  };
  if (!poolSource.value) {
    return { ...report, status: 'failed', generatedAt: new Date().toISOString(), scannedPoolCount: null, candidates: [], coverage: [poolSource.coverage] };
  }
  const { data, included } = poolSource.value;
  const includedById = new Map((Array.isArray(included) ? included : []).filter((item) => typeof item?.id === 'string').map((item) => [item.id, item.attributes]));
  const fetchedAtMs = Date.parse(poolSource.coverage.fetchedAt) || Date.now();
  const page = data.slice(0, 20);
  const pools = page.map((record) => readPool(record, includedById, fetchedAtMs, withActivity));
  const recent = pools.filter((pool) => pool && pool.ageHours <= policy.maxAgeHours && pool.liquidityUsd >= policy.minLiquidityUsd);
  const score = focus ? (pool) => POOL_FOCUS[focus](pool) ?? -1 : () => 0;
  const eligible = recent
    .filter((pool) => matchesOptionalFilters(pool, policy))
    .sort((a, b) => score(b) - score(a) || (b.transactions24h ?? -1) - (a.transactions24h ?? -1) || b.liquidityUsd - a.liquidityUsd || a.ageHours - b.ageHours);
  // Deduplicate after ranking so repeated provider records cannot take multiple slots.
  const selected = [];
  const addresses = new Set();
  for (const pool of eligible) {
    if (addresses.has(pool.address)) continue;
    selected.push(pool);
    addresses.add(pool.address);
    if (selected.length === policy.limit) break;
  }

  const tokenAddresses = enrich ? [...new Set(selected.flatMap((pool) => pool.baseToken ? [pool.baseToken.address] : []))] : [];
  const tokenSources = await Promise.all(tokenAddresses.map((tokenAddress) => readSource(
    `base-token:${tokenAddress}`,
    TOKEN_TOOL,
    { network: NETWORK, tokenAddress },
    (response) => response?.data?.attributes?.address === tokenAddress ? response.data.attributes : null,
    client,
  )));
  const tokensByAddress = new Map(tokenAddresses.map((address, index) => [address, tokenSources[index]]));
  const candidates = selected.map((pool) => enrich
    ? addSecuritySignals(pool, tokensByAddress.get(pool.baseToken?.address))
    : { ...pool, ageHours: Number(pool.ageHours.toFixed(2)), sourceIds: ['pools'] });
  const coverage = [poolSource.coverage, ...tokenSources.map((tokenSource) => tokenSource.coverage)];
  if (pools.includes(null)) caveats.push('Some provider rows lacked a verifiable Solana address, creation time or reserve and were excluded.');
  const missingFilterData = recent.some((pool) => isMissingFilterData(pool, policy));
  if (missingFilterData) caveats.push('Some provider rows lacked data for a requested filter and were excluded.');
  const partial = pools.includes(null) || missingFilterData || candidates.some((candidate) =>
    !candidate.baseToken || candidate.transactions24h === null || (enrich && Object.values(candidate.securitySignals).includes(null))
  );
  return {
    ...report,
    status: partial ? 'partial' : 'complete',
    generatedAt: new Date().toISOString(),
    scannedPoolCount: page.length,
    candidates,
    coverage,
  };
}
