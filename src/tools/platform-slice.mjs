import { AppError } from '../errors.mjs';
import { prepareSolanaPoolScout, runSolanaPoolScout, SCOUT_MAX_CANDIDATES } from '../workflows/solana-pool-scout.mjs';
import { POOL_FILTER_SCHEMA } from './pool-policy.mjs';

const screenProperties = {
  ...POOL_FILTER_SCHEMA,
  quoteMint: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
  limit: { type: 'integer', minimum: 1, maximum: SCOUT_MAX_CANDIDATES, default: SCOUT_MAX_CANDIDATES },
  enrich: { type: 'boolean', default: false },
};

function screenPolicy(input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !Object.hasOwn(screenProperties, key))) {
    throw new AppError('New Pool Screen requires a JSON object with supported fields.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return prepareSolanaPoolScout({ enrich: false, ...input });
}

export const PLATFORM_SLICE_TOOLS = [
  {
    id: 'cn.solana.new_pool_screen',
    name: 'Solana New Pool Screen',
    description: 'Rank recent Solana pools by transaction count. Filter by age, liquidity, volume, DEX, or quote mint, with optional authority and holder checks on the base mint.',
    tags: ['solana', 'new', 'pools', 'launch', 'dex', 'liquidity', 'volume', 'scan'],
    provider: 'cryptonode',
    sourceProviders: ['coingecko'],
    maxProviderCalls: 1 + SCOUT_MAX_CANDIDATES,
    endpoint: 'POST /v1/execute',
    required: [],
    input: {
      maxAgeHours: 'integer (default 24)',
      minLiquidityUsd: 'integer (default 25000)',
      minVolume24hUsd: 'integer (optional)',
      dexId: 'CoinGecko DEX identifier (optional)',
      quoteMint: 'Solana mint address (optional)',
      limit: `integer (default ${SCOUT_MAX_CANDIDATES})`,
      enrich: 'boolean (default false)',
    },
    inputSchema: { type: 'object', properties: screenProperties, required: [], additionalProperties: false },
    docsUrl: 'https://docs.coingecko.com/reference/pools-megafilter',
    estimateProviderCalls(input) {
      const policy = screenPolicy(input);
      return policy.enrich ? 1 + policy.limit : 1;
    },
    prepare(input) {
      const policy = screenPolicy(input);
      return async (client) => {
        const report = await runSolanaPoolScout(policy, client);
        const status = report.status === 'complete' && report.candidates.length === 0 ? 'empty' : report.status;
        const data = { ...report, status };
        const meta = {
          provider: 'cryptonode',
          fetchedAt: data.generatedAt,
          attribution: { label: 'Market data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' },
        };
        return { data, status, meta };
      };
    },
  },
];
