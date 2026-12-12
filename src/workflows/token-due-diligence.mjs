import { AppError } from '../errors.mjs';
import { executeTool } from '../registry.mjs';
import { validateNetwork, validateTokenAddress } from '../validation.mjs';

function numeric(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractData(result) {
  return result.status === 'fulfilled' ? result.value.data?.data : undefined;
}

function marketValue(values, address, network) {
  if (!isRecord(values)) return null;
  if (Object.hasOwn(values, address)) return numeric(values[address]);
  if (network === 'solana' || !address.startsWith('0x')) return null;

  const normalizedAddress = address.toLowerCase();
  const key = Object.keys(values).find((value) => value.toLowerCase() === normalizedAddress);
  return numeric(values[key]);
}

function makeCoverage(toolId, result, { valid, available, unavailableMessage }) {
  const error = result.status === 'rejected' && result.reason instanceof AppError ? result.reason : null;
  const meta = result.status === 'fulfilled' ? result.value.meta : error?.details;
  const coverage = {
    source: 'CoinGecko',
    toolId,
    ...(meta && {
      provider: meta.provider,
      requestId: meta.requestId,
      fetchedAt: meta.fetchedAt,
      latencyMs: meta.latencyMs,
      sourceUrl: meta.sourceUrl,
      upstreamStatus: meta.upstreamStatus,
    }),
  };

  if (result.status === 'rejected') {
    return { ...coverage, status: 'failed', error: error?.code || 'UPSTREAM_ERROR', message: error?.message || 'Data source unavailable.' };
  }
  if (!valid) {
    return { ...coverage, status: 'failed', error: 'COINGECKO_INVALID_RESPONSE', message: 'CoinGecko returned an unexpected response shape.' };
  }
  if (!available) {
    return { ...coverage, status: 'unavailable', error: 'COINGECKO_NO_DATA', message: unavailableMessage };
  }
  return { ...coverage, status: 'success' };
}

export async function runTokenDueDiligence({ tokenAddress, network = 'solana' }, client) {
  const safeNetwork = validateNetwork(network);
  const safeAddress = validateTokenAddress(tokenAddress, safeNetwork);

  const tasks = await Promise.allSettled([
    executeTool('cg.onchain.token_info', { network: safeNetwork, tokenAddress: safeAddress }, client),
    executeTool('cg.onchain.token_pools', { network: safeNetwork, tokenAddress: safeAddress, page: 1 }, client),
    executeTool('cg.onchain.token_price', { network: safeNetwork, tokenAddress: safeAddress }, client),
  ]);

  const [infoResult, poolsResult, priceResult] = tasks;
  const infoPayload = extractData(infoResult);
  const info = isRecord(infoPayload?.attributes) ? infoPayload.attributes : null;
  const poolsPayload = extractData(poolsResult);
  const pools = Array.isArray(poolsPayload) && poolsPayload.every((pool) => isRecord(pool?.attributes)) ? poolsPayload : null;
  const pricePayload = extractData(priceResult);
  const priceAttributes = isRecord(pricePayload?.attributes) ? pricePayload.attributes : null;
  const market = {
    priceUsd: marketValue(priceAttributes?.token_prices, safeAddress, safeNetwork),
    marketCapUsd: marketValue(priceAttributes?.market_cap_usd, safeAddress, safeNetwork),
    volume24hUsd: marketValue(priceAttributes?.h24_volume_usd, safeAddress, safeNetwork),
    priceChange24hPct: marketValue(priceAttributes?.h24_price_change_percentage, safeAddress, safeNetwork),
    totalPoolReserveUsd: marketValue(priceAttributes?.total_reserve_in_usd, safeAddress, safeNetwork),
  };

  const included = poolsResult.status === 'fulfilled' && Array.isArray(poolsResult.value.data?.included) ? poolsResult.value.data.included : [];
  const includedById = new Map(included.filter(isRecord).map((item) => [item.id, item]));

  const normalizedPools = (pools || []).slice(0, 5).map((pool) => {
    const attributes = pool.attributes;
    const dexId = pool.relationships?.dex?.data?.id || null;
    return {
      name: attributes.name || null,
      address: attributes.address || null,
      dex: includedById.get(dexId)?.attributes?.name || dexId,
      dexId,
      liquidityUsd: numeric(attributes.reserve_in_usd),
      volume24hUsd: numeric(attributes.volume_usd?.h24),
      priceChange24hPct: numeric(attributes.price_change_percentage?.h24),
      transactions24h: attributes.transactions?.h24 || null,
      createdAt: attributes.pool_created_at || null,
    };
  });

  const top10Pct = numeric(info?.holders?.distribution_percentage?.top_10);

  const observations = [];
  if (info?.mint_authority === 'no') observations.push('The data reports no active mint authority.');
  else if (info?.mint_authority === 'yes') observations.push('The data reports an active mint authority; supply may be expandable.');
  else observations.push('Mint authority status is unavailable or unknown.');

  if (info?.freeze_authority === 'no') observations.push('The data reports no active freeze authority.');
  else if (info?.freeze_authority === 'yes') observations.push('The data reports an active freeze authority.');
  else observations.push('Freeze authority status is unavailable or unknown.');

  if (info?.is_honeypot === 'true' || info?.is_honeypot === true) observations.push('A honeypot warning is reported by the source.');
  else if (info?.is_honeypot === 'false' || info?.is_honeypot === false) observations.push('The source does not currently flag this token as a honeypot. This is not a guarantee of safety.');
  else observations.push('Honeypot status is unknown; do not treat missing data as a clean result.');

  if (top10Pct !== null) observations.push(`The top 10 holder group accounts for ${top10Pct}% of reported supply; this is a concentration indicator, not proof of manipulation.`);
  if (info?.gt_verified === true) observations.push('The token is marked GeckoTerminal-verified.');
  else if (info?.gt_verified === false) observations.push('The token is not marked GeckoTerminal-verified.');

  const coverage = [
    makeCoverage('cg.onchain.token_info', infoResult, {
      valid: infoPayload === null || info !== null,
      available: info !== null && Object.keys(info).length > 0,
      unavailableMessage: 'CoinGecko did not return metadata for this token.',
    }),
    makeCoverage('cg.onchain.token_pools', poolsResult, {
      valid: poolsPayload === null || pools !== null,
      available: pools?.length > 0,
      unavailableMessage: 'CoinGecko did not return any pools for this token.',
    }),
    makeCoverage('cg.onchain.token_price', priceResult, {
      valid: pricePayload === null || (priceAttributes !== null && (priceAttributes.token_prices == null || isRecord(priceAttributes.token_prices))),
      available: market.priceUsd !== null,
      unavailableMessage: 'CoinGecko did not return a USD price for this token.',
    }),
  ];
  const successCount = coverage.filter((item) => item.status === 'success').length;

  return {
    workflow: 'token_due_diligence',
    status: successCount === coverage.length ? 'complete' : successCount > 0 ? 'partial' : 'failed',
    generatedAt: new Date().toISOString(),
    token: {
      network: safeNetwork,
      address: safeAddress,
      name: info?.name || null,
      symbol: info?.symbol || null,
      decimals: info?.decimals ?? null,
      imageUrl: info?.image_url || null,
      coingeckoCoinId: info?.coingecko_coin_id || null,
      description: info?.description || null,
      categories: Array.isArray(info?.categories) ? info.categories : [],
      geckoTerminalVerified: info?.gt_verified ?? null,
      geckoTerminalScore: numeric(info?.gt_score),
    },
    market,
    holders: info?.holders ? {
      count: numeric(info.holders.count),
      concentration: {
        top10Pct,
        next10Pct: numeric(info.holders.distribution_percentage?.['11_20']),
        next20Pct: numeric(info.holders.distribution_percentage?.['21_40']),
        remainderPct: numeric(info.holders.distribution_percentage?.rest),
      },
      lastUpdated: info.holders.last_updated || null,
    } : null,
    securitySignals: info ? {
      mintAuthority: info.mint_authority ?? null,
      freezeAuthority: info.freeze_authority ?? null,
      honeypot: info.is_honeypot ?? null,
      developerHoldingPct: numeric(info.developer_holding_percentage),
      nsfw: info.is_nsfw ?? null,
    } : null,
    topPools: normalizedPools,
    observations,
    coverage,
    caveats: [
      'This is a data summary, not an investment recommendation or a guarantee that a token is safe.',
      'Security and holder signals are source-reported and may be incomplete, delayed, or unknown.',
      'Unverified token market capitalization may be unavailable or differ from fully diluted valuation.',
      'No overall risk score is generated; observations are shown separately to avoid false precision.',
    ],
  };
}
