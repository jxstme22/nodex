import { discoverTools, isPoolScoutQuery } from './discovery.mjs';
import { AppError } from './errors.mjs';
import { runSolanaPoolScout } from './workflows/solana-pool-scout.mjs';
import { runSolanaTokenProfile } from './workflows/solana-token-profile.mjs';
import { runTokenDueDiligence } from './workflows/token-due-diligence.mjs';

export const WORKFLOW_DEFINITIONS = [
  {
    id: 'token_due_diligence',
    name: 'Token due diligence',
    description: 'Review a token’s liquidity, market activity, holders, and source-reported security signals.',
    input: { tokenAddress: 'string', network: 'string (optional, defaults to solana)' },
  },
  {
    id: 'solana_pool_scout',
    name: 'Solana pool scout',
    description: 'Rank recent Solana DEX pools by reported trading activity and check base-token signals.',
    input: { maxAgeHours: 'integer (1–168)', minLiquidityUsd: 'integer (1–100000000)', limit: 'integer (1–5)' },
  },
  {
    id: 'solana_token_profile',
    name: 'Solana token profile',
    description: 'Combine token market data with finalized Solana mint state and compare source-reported authority signals.',
    input: { tokenAddress: 'string (Solana mint)' },
  },
];

const REVIEW_INTENT = /\b(?:due diligence|research|investigate|review|assess|risk|security|holders?|check|audit)\b/i;
const CROSS_CHECK_INTENT = /\b(?:cross[ -]?check|reconcile|token profile)\b/i;
const FOLLOW_UP = /\b(?:then\b[\s\S]*?\b(?:investigate|review|research|cross[ -]?check|check|assess|due diligence)|(?:investigate|review|research|cross[ -]?check|check|assess)\s+(?:the\s+)?(?:most active|top|leading|selected|first|best))\b/i;
const MINT = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;

function invalidQuery(message, code = 'INVALID_RESEARCH_QUERY') {
  return new AppError(message, { code, status: 400 });
}

function policyFromQuery(query) {
  const age = query.match(/\b(?:last|past|within)\s+(?:the\s+)?(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|days?|d)\b/i);
  const liquidity = query.match(/\b(?:above|over|at least|min(?:imum)?(?: of)?)\s+\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)(?:\s*([km])(?=\b))?(?!(?:\w|[,.]\d))/i);
  const amount = liquidity ? Number(liquidity[1].replaceAll(',', '')) : undefined;
  const unit = liquidity?.[2]?.toLowerCase();
  return {
    maxAgeHours: age ? Number(age[1]) * (/^d/i.test(age[2]) ? 24 : 1) : undefined,
    minLiquidityUsd: amount === undefined ? undefined : amount * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1),
  };
}

function evidenceFor(review, scout, profile) {
  const groups = [
    ['scout', scout?.coverage],
    ['review', review?.coverage],
    ['profile', profile?.coverage],
  ];
  return groups.flatMap(([stage, entries]) => (entries ?? []).map((entry) => ({
    ...entry,
    id: `${stage}:${entry.id ?? entry.toolId}`,
    stage,
    referenceUrl: evidenceReference({ stage, entry, review, profile }),
  })));
}

function evidenceReference({ stage, entry, review, profile }) {
  if (entry.provider === 'solana') return entry.sourceUrl;
  if (entry.id === 'pools') return 'https://docs.coingecko.com/reference/pools-megafilter';
  const address = review?.token.address && stage === 'review' ? review.token.address
    : profile?.tokenAddress && stage === 'profile' ? profile.tokenAddress
      : entry.id?.slice('base-token:'.length);
  return address ? `https://www.geckoterminal.com/solana/tokens/${address}` : undefined;
}

function reviewClaims(review, evidence, stage = 'review') {
  const fields = [
    ['Token price', review.market.priceUsd, 'USD', 'cg.onchain.token_price'],
    ['24-hour token volume', review.market.volume24hUsd, 'USD', 'cg.onchain.token_price'],
    ['Top 10 holder concentration', review.holders?.concentration.top10Pct, '%', 'cg.onchain.token_info'],
    ['Active mint authority reported', review.securitySignals?.mintAuthority, null, 'cg.onchain.token_info'],
    ['Active freeze authority reported', review.securitySignals?.freezeAuthority, null, 'cg.onchain.token_info'],
    ['Leading returned pool liquidity', review.topPools[0]?.liquidityUsd, 'USD', 'cg.onchain.token_pools'],
  ];
  return fields.flatMap(([metric, value, unit, toolId]) => {
    const source = evidence.find((entry) => entry.stage === stage && entry.toolId === toolId && entry.status === 'success');
    if (value === null || value === undefined || value === 'unknown' || !source) return [];
    return [{ metric, value, unit, evidenceIds: [source.id] }];
  });
}

function profileClaims(profile, evidence) {
  const claims = reviewClaims(profile, evidence, 'profile');
  const source = evidence.find((entry) => entry.toolId === 'solana.rpc.mint' && entry.status === 'success');
  if (!source || !profile.mint) return claims;
  const mint = profile.mint;
  return [
    { metric: 'Finalized supply (raw units)', value: mint.supplyRaw, evidenceIds: [source.id] },
    { metric: 'Mint decimals', value: mint.decimals, evidenceIds: [source.id] },
    ...claims,
  ];
}

function scoutClaims(candidate, evidence) {
  const source = evidence.find((entry) => entry.id === 'scout:pools' && entry.status === 'success');
  if (!candidate || !source) return [];
  const fields = [
    ['Selected pool liquidity', candidate.liquidityUsd, 'USD'],
    ['Selected pool 24-hour transactions', candidate.transactions24h, 'transactions'],
    ['Selected pool creation time', candidate.createdAt, null],
  ];
  return fields.flatMap(([metric, value, unit]) => value === null || value === undefined
    ? []
    : [{ metric, value, unit, evidenceIds: [source.id] }]);
}

function reuseTokenInfo(client) {
  const responses = new Map();
  return {
    solana: client.solana,
    async get(path, query, operation) {
      if (operation?.toolId !== 'cg.onchain.token_info') return client.get(path, query, operation);
      const cacheKey = JSON.stringify([path, Object.entries(query).sort(([left], [right]) => left.localeCompare(right))]);
      if (responses.has(cacheKey)) return responses.get(cacheKey);
      const response = await client.get(path, query, operation);
      responses.set(cacheKey, response);
      return response;
    },
  };
}

export async function runResearch({ query, tokenAddress, network = 'solana', maxAgeHours, minLiquidityUsd, limit } = {}, providerClient) {
  if (typeof query !== 'string' || query.trim().length < 2 || query.length > 256) {
    throw invalidQuery('query must contain between 2 and 256 characters.');
  }
  if (network !== 'solana') throw invalidQuery('The research agent supports Solana.', 'INVALID_NETWORK');

  const task = query.trim();
  const client = reuseTokenInfo(providerClient);
  const discovery = discoverTools(task, network);
  const scoutRequested = isPoolScoutQuery(task);
  const followUpRequested = scoutRequested && FOLLOW_UP.test(task);
  const profileRequested = CROSS_CHECK_INTENT.test(task);
  const mints = [...new Set(task.match(MINT) ?? [])];
  if (scoutRequested && (tokenAddress !== undefined || mints.length)) {
    throw invalidQuery('Provide a pool scout request or a specific token mint to review.');
  }
  if (!scoutRequested && tokenAddress === undefined && mints.length > 1) {
    throw invalidQuery('Provide one Solana token mint to review.');
  }

  const steps = [];
  let scout = null;
  let review = null;
  let profile = null;
  let selectedPool = null;
  let skippedReview = false;
  let addressToReview;
  if (scoutRequested) {
    const inferred = policyFromQuery(task);
    scout = await runSolanaPoolScout({
      maxAgeHours: maxAgeHours ?? inferred.maxAgeHours,
      minLiquidityUsd: minLiquidityUsd ?? inferred.minLiquidityUsd,
      limit,
    }, client);
    steps.push({ workflow: scout.workflow, reason: 'Screen recent Solana pools against the requested policy.', status: scout.status });

    if (followUpRequested) {
      const candidate = scout.candidates.find((pool) => pool.baseToken?.address && Number.isFinite(pool.transactions24h));
      if (candidate) {
        selectedPool = {
          poolAddress: candidate.address,
          tokenAddress: candidate.baseToken.address,
          reason: 'First pool in the ranked sample with a valid base mint and a reported 24-hour transaction count.',
        };
        addressToReview = selectedPool.tokenAddress;
      } else {
        skippedReview = true;
        steps.push({ workflow: profileRequested ? 'solana_token_profile' : 'token_due_diligence', reason: 'The sample did not contain a candidate with a valid base mint and reported activity.', status: 'skipped' });
      }
    }
  } else if (tokenAddress !== undefined || mints.length || REVIEW_INTENT.test(task) || profileRequested) {
    addressToReview = tokenAddress ?? mints[0];
    if (!addressToReview) throw invalidQuery('Include the Solana mint address in the query or pass tokenAddress.', 'TOKEN_ADDRESS_REQUIRED');
  } else {
    throw invalidQuery('Ask to review one Solana token mint or scout recent Solana pools.', 'UNSUPPORTED_RESEARCH_QUERY');
  }

  if (addressToReview) {
    const args = { tokenAddress: addressToReview, network };
    if (profileRequested) profile = await runSolanaTokenProfile(args, client);
    else review = await runTokenDueDiligence(args, client);
    const result = profile ?? review;
    const reason = profile ? 'Compare CoinGecko market and authority data with the finalized mint state.' : 'Review the requested Solana token mint.';
    steps.push({ workflow: result.workflow, reason: selectedPool ? `${selectedPool.reason} ${reason}` : reason, status: result.status });
  }

  const evidence = evidenceFor(review, scout, profile);
  const candidate = scout?.candidates.find((pool) => pool.address === selectedPool?.poolAddress);
  const reviewFindings = profile ? profileClaims(profile, evidence) : review ? reviewClaims(review, evidence) : [];
  const claims = [...scoutClaims(candidate, evidence), ...reviewFindings];
  const states = [scout?.status, review?.status, profile?.status].filter(Boolean);
  const status = states.every((state) => state === 'failed') ? 'failed'
    : skippedReview || states.some((state) => state !== 'complete') ? 'partial' : 'complete';

  return {
    query: task,
    network,
    status,
    generatedAt: new Date().toISOString(),
    attribution: { label: 'Powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' },
    discovery,
    steps,
    selectedPool,
    claims,
    evidence,
    results: { scout, review, ...(profile ? { profile } : {}) },
  };
}
