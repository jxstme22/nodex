import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';

const TOOL_ID = 'cn.solana.mint_authorities';
const RPC_DOCS = 'https://solana.com/docs/rpc/http/getaccountinfo';
const INFO_DOCS = 'https://docs.coingecko.com/reference/token-info-contract-address';
const MINT_PATTERN = '^[1-9A-HJ-NP-Za-km-z]{32,44}$';
const MINT_ADDRESS = new RegExp(MINT_PATTERN);
const AUTHORITIES = ['mintAuthority', 'freezeAuthority'];

const POLICY_REQUIREMENTS = {
  finalized: { providers: ['solana'], mode: 'all' },
  reported: { providers: ['coingecko'], mode: 'all' },
  fallback: { providers: ['solana', 'coingecko'], mode: 'any' },
  compare: { providers: ['solana', 'coingecko'], mode: 'all' },
};
const FALLBACK_CODES = new Set([
  'SOLANA_RPC_NOT_CONFIGURED', 'MANAGED_PROVIDER_DISABLED', 'MANAGED_PROVIDER_UNAVAILABLE',
  'SOLANA_RPC_NETWORK_ERROR', 'SOLANA_RPC_TIMEOUT',
]);

function prepareInput(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => key !== 'tokenAddress' && key !== 'policy')) {
    throw new AppError('Mint authorities accepts an object with tokenAddress and optional policy.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  const { tokenAddress, policy = 'finalized' } = input;
  if (typeof policy !== 'string' || !Object.hasOwn(POLICY_REQUIREMENTS, policy)) {
    throw new AppError('policy must be finalized, reported, fallback, or compare.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return { address: validateTokenAddress(tokenAddress, 'solana'), policy };
}

function provenance(meta) {
  if (!meta) return {};
  const { requestId, fetchedAt, latencyMs, sourceUrl, upstreamStatus } = meta;
  return { requestId, fetchedAt, latencyMs, sourceUrl, upstreamStatus };
}

function sourceFailure(message, code, details) {
  return new AppError(message, { code, status: 502, details: provenance(details) });
}

function finalizedAuthority(value) {
  return { active: value !== null, address: value };
}

function reportedAuthority(value) {
  return { active: value === 'yes' ? true : value === 'no' ? false : null, address: null };
}

async function readFinalized(address, client) {
  if (!client.solana) throw new AppError('Solana RPC is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
  const { data, meta } = await client.solana.getMint(address, { toolId: TOOL_ID });
  if (data?.address !== address) {
    throw sourceFailure('Solana RPC mint identity did not match the request.', 'SOLANA_RPC_MINT_MISMATCH', meta);
  }
  const { slot, mintAuthority, freezeAuthority } = data;
  const validAuthority = (authority) => authority === null || (typeof authority === 'string' && MINT_ADDRESS.test(authority));
  if (!Number.isSafeInteger(slot) || slot < 0 || !validAuthority(mintAuthority) || !validAuthority(freezeAuthority)) {
    throw sourceFailure('Solana RPC returned an invalid finalized mint observation.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
  }
  return {
    data: { source: 'solana', basis: 'finalized', slot, mintAuthority: finalizedAuthority(mintAuthority), freezeAuthority: finalizedAuthority(freezeAuthority) },
    coverage: { ...provenance(meta), provider: 'solana', status: 'success', docsUrl: RPC_DOCS },
  };
}

async function readReported(address, client) {
  const path = `/onchain/networks/solana/tokens/${encodeURIComponent(address)}/info`;
  const { data, meta } = await client.get(path, {}, { toolId: TOOL_ID });
  const record = data?.data;
  const attributes = record?.attributes;
  if (attributes?.address !== address || (record.id !== undefined && record.id !== `solana_${address}`)) {
    throw sourceFailure('CoinGecko token identity did not match the request.', 'COINGECKO_MINT_MISMATCH', meta);
  }
  const mintAuthority = reportedAuthority(attributes.mint_authority);
  const freezeAuthority = reportedAuthority(attributes.freeze_authority);
  const status = mintAuthority.active === null && freezeAuthority.active === null ? 'unavailable' : 'success';
  return {
    data: { source: 'coingecko', basis: 'reported', slot: null, mintAuthority, freezeAuthority },
    coverage: { ...provenance(meta), provider: 'coingecko', status, docsUrl: INFO_DOCS },
  };
}

function hasData(observation) {
  return observation && AUTHORITIES.some((field) => observation[field].active !== null);
}

function mayFallback(error) {
  if (!(error instanceof AppError)) return false;
  const upstreamStatus = error.details?.upstreamStatus;
  return FALLBACK_CODES.has(error.code)
    || (error.code === 'SOLANA_RPC_REQUEST_FAILED' && Number.isInteger(upstreamStatus) && upstreamStatus >= 500 && upstreamStatus < 600);
}

function failedSource(provider, error) {
  if (!(error instanceof AppError)) throw error;
  return {
    data: null,
    coverage: {
      ...provenance(error.details), provider, status: 'failed', error: error.code, message: error.message,
      docsUrl: provider === 'solana' ? RPC_DOCS : INFO_DOCS,
    },
  };
}

async function observationsFor(address, policy, client) {
  if (policy === 'reported') return [await readReported(address, client)];
  if (policy === 'compare') return Promise.all([
    readFinalized(address, client).catch((error) => failedSource('solana', error)),
    readReported(address, client).catch((error) => failedSource('coingecko', error)),
  ]);
  try {
    return [await readFinalized(address, client)];
  } catch (error) {
    if (policy !== 'fallback' || !mayFallback(error)) throw error;
    const reported = await readReported(address, client).catch((reportedError) => failedSource('coingecko', reportedError));
    return [failedSource('solana', error), reported];
  }
}

function summarize(address, policy, observations) {
  const sources = Object.fromEntries(observations.map(({ data, coverage }) => [coverage.provider, data]));
  const selected = hasData(sources.solana) ? sources.solana : hasData(sources.coingecko) ? sources.coingecko : null;
  const comparisons = policy !== 'compare' ? [] : AUTHORITIES.map((field) => {
    const finalized = sources.solana?.[field].active ?? null;
    const reported = sources.coingecko?.[field].active ?? null;
    return { field, finalized, reported, status: finalized === null || reported === null ? 'unavailable' : finalized === reported ? 'match' : 'disagree' };
  });
  let status;
  if (observations.every(({ data }) => data === null)) status = 'failed';
  else if (!selected) status = 'no_data';
  else if (AUTHORITIES.some((field) => selected[field].active === null) || comparisons.some((item) => item.status === 'unavailable')) status = 'partial';
  else status = 'complete';
  return {
    network: 'solana', tokenAddress: address, policy, status, selectedSource: selected?.source ?? null,
    mintAuthority: selected?.mintAuthority ?? null, freezeAuthority: selected?.freezeAuthority ?? null,
    fallbackUsed: policy === 'fallback' && observations.length > 1,
    sources, comparisons, coverage: observations.map(({ coverage }) => coverage),
    notes: ['Solana RPC observes a finalized slot. CoinGecko reports authority flags without a matching finalized slot.'],
    ...(Object.hasOwn(sources, 'coingecko') ? { attribution: { label: 'Data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' } } : {}),
  };
}

export const AUTHORITY_ROUTE_TOOLS = [
  {
    id: TOOL_ID,
    name: 'Solana mint authorities',
    description: 'Check whether mint and freeze authorities are active. Choose finalized Solana RPC, CoinGecko-reported flags, bounded fallback, or a comparison of both.',
    tags: ['solana', 'mint', 'security', 'authority', 'freeze', 'compare', 'fallback'],
    provider: 'cryptonode',
    sourceProviders: ['solana', 'coingecko'],
    sourceSelection: true,
    maxProviderCalls: 2,
    endpoint: 'POST /v1/execute',
    required: ['tokenAddress'],
    input: { tokenAddress: 'string (Solana mint)', policy: 'finalized, reported, fallback, or compare (default finalized)' },
    inputSchema: {
      type: 'object', required: ['tokenAddress'], additionalProperties: false,
      properties: {
        tokenAddress: { type: 'string', pattern: MINT_PATTERN },
        policy: { type: 'string', enum: Object.keys(POLICY_REQUIREMENTS), default: 'finalized' },
      },
    },
    docsUrl: RPC_DOCS,
    estimateProviderCalls(input) {
      return POLICY_REQUIREMENTS[prepareInput(input).policy].providers.length;
    },
    providerRequirements(input) {
      const { providers, mode } = POLICY_REQUIREMENTS[prepareInput(input).policy];
      return { providers: [...providers], mode };
    },
    prepare(input) {
      const { address, policy } = prepareInput(input);
      return async (client) => {
        const observations = await observationsFor(address, policy, client);
        const data = summarize(address, policy, observations);
        return { data, status: data.status, meta: { provider: 'cryptonode', fetchedAt: new Date().toISOString() } };
      };
    },
  },
];
