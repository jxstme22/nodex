import { AppError } from './errors.mjs';
import { loadEnv } from './config.mjs';
import { boundedInteger, SUPPORTED_NETWORKS, validateNetwork, validateTokenAddress } from './validation.mjs';
import { MARKET_TOOLS } from './tools/market.mjs';
import { ACTIVITY_TOOLS } from './tools/activity.mjs';
import { PLATFORM_SLICE_TOOLS } from './tools/platform-slice.mjs';
import { SUPPLY_TOOLS } from './tools/supply.mjs';
import { TREASURY_TOOLS } from './tools/treasury.mjs';
import { AUTHORITY_ROUTE_TOOLS } from './tools/authority-route.mjs';
import { POOL_MOVE_TOOLS } from './tools/pool-move.mjs';
import { SWAP_QUOTE_TOOLS } from './tools/swap-quote.mjs';
import { POOL_WATCH_TOOLS } from './tools/pool-watch.mjs';
import { EXPANSION_TOOLS } from './tools/expansion.mjs';
import { SCOUT_POOL_MOVE_TOOLS } from './tools/scout-pool-move.mjs';
import { SOURCE_TOOLS } from './tools/sources.mjs';
import { ONCHAIN_TOOLS } from './tools/onchain.mjs';
import { PLAYBOOK_TOOLS, RESEARCH_PLAYBOOKS } from './playbooks/index.mjs';
import { POOL_FILTER_SCHEMA, POOL_MEGAFILTER_SORT, POOL_MEGAFILTER_SORTS, validatePoolMegafilterArgs } from './tools/pool-policy.mjs';

export { POOL_FILTER_SCHEMA, POOL_MEGAFILTER_SORT, validatePoolMegafilterArgs } from './tools/pool-policy.mjs';

const NETWORK_DEFAULT = 'solana';
const NETWORK_SCHEMA = { type: 'string', enum: [...SUPPORTED_NETWORKS] };
const DEFAULT_NETWORK_SCHEMA = { ...NETWORK_SCHEMA, default: NETWORK_DEFAULT };
const TOKEN_ADDRESS_SCHEMA = { type: 'string', minLength: 16, maxLength: 128 };
const PAGE_SCHEMA = { type: 'integer', minimum: 1, maximum: 10, default: 1 };
const TOKEN_POOL_SORTS = ['h24_volume_usd_liquidity_desc', 'h24_tx_count_desc', 'h24_volume_usd_desc'];
const NETWORK_POOL_SORTS = ['h24_tx_count_desc', 'h24_volume_usd_desc'];

const CATALOG_CLASSES = {
  compatibility: ['source', 'computed', 'playbook'],
  skills: ['computed', 'playbook'],
  playbooks: ['playbook'],
};
loadEnv();
export const CATALOG_MODE = process.env.TRACEPIER_CATALOG || 'playbooks';
if (!Object.hasOwn(CATALOG_CLASSES, CATALOG_MODE)) {
  throw new Error('TRACEPIER_CATALOG must be compatibility, skills, or playbooks.');
}
export const RETIRED_TOOL_IDS = Object.freeze(CATALOG_MODE === 'compatibility' ? [] : POOL_WATCH_TOOLS.map(({ id }) => id));

const baseDefinitions = [
  {
    id: 'cg.onchain.token_info',
    name: 'Token information and security signals',
    description: 'Get onchain token metadata, GeckoTerminal verification and score, holder count and concentration, mint/freeze authority, honeypot status, and launchpad details for a token contract address.',
    tags: ['token', 'metadata', 'security', 'holders', 'concentration', 'mint authority', 'freeze authority', 'honeypot', 'solana'],
    required: ['tokenAddress'],
    input: { tokenAddress: 'string', network: 'string (optional, defaults to solana)' },
    properties: { tokenAddress: TOKEN_ADDRESS_SCHEMA, network: DEFAULT_NETWORK_SCHEMA },
    endpoint: 'GET /onchain/networks/{network}/tokens/{address}/info',
    docsUrl: 'https://docs.coingecko.com/reference/token-info-contract-address',
  },
  {
    id: 'cg.onchain.token_pools',
    name: 'Top liquidity pools for a token',
    description: 'Find a token’s leading DEX pools with liquidity reserves, 24-hour volume, price changes, transaction counts, pool age, and DEX identity.',
    tags: ['token', 'pools', 'liquidity', 'volume', 'dex', 'trades', 'price movement'],
    required: ['tokenAddress'],
    input: { tokenAddress: 'string', network: 'string (optional)', sort: 'string (optional)', page: 'integer (optional)' },
    properties: { tokenAddress: TOKEN_ADDRESS_SCHEMA, network: DEFAULT_NETWORK_SCHEMA, sort: { type: 'string', enum: TOKEN_POOL_SORTS, default: TOKEN_POOL_SORTS[0] }, page: PAGE_SCHEMA },
    endpoint: 'GET /onchain/networks/{network}/tokens/{token_address}/pools',
    docsUrl: 'https://docs.coingecko.com/reference/top-pools-contract-address',
  },
  {
    id: 'cg.onchain.search_pools',
    name: 'Search pools and tokens',
    description: 'Search by token name, symbol, token contract address, or pool address and return matching DEX pools.',
    tags: ['search', 'find', 'token', 'pool', 'symbol', 'address', 'discovery'],
    required: ['query'],
    input: { query: 'string', network: 'string (optional)', page: 'integer (optional)' },
    properties: { query: { type: 'string', minLength: 2, maxLength: 128 }, network: NETWORK_SCHEMA, page: PAGE_SCHEMA },
    endpoint: 'GET /onchain/search/pools',
    docsUrl: 'https://docs.coingecko.com/reference/search-pools',
  },
  {
    id: 'cg.onchain.token_price',
    name: 'Onchain token price',
    description: 'Get current USD price, market cap, 24-hour volume, 24-hour price change, and total pool reserves for a token address.',
    tags: ['price', 'market cap', 'volume', 'quote', 'token', 'valuation'],
    required: ['tokenAddress'],
    input: { tokenAddress: 'string', network: 'string (optional)', mcapFdvFallback: 'boolean (optional)' },
    properties: { tokenAddress: TOKEN_ADDRESS_SCHEMA, network: DEFAULT_NETWORK_SCHEMA, mcapFdvFallback: { type: 'boolean', default: false } },
    endpoint: 'GET /onchain/simple/networks/{network}/token_price/{addresses}',
    docsUrl: 'https://docs.coingecko.com/reference/onchain-simple-price',
  },
  {
    id: 'cg.onchain.top_pools',
    name: 'Top pools on a network',
    description: 'Discover the busiest or highest-volume DEX pools on a network, including reserve liquidity, 24-hour volume, transactions, and price movement.',
    tags: ['top', 'trending', 'network', 'pools', 'solana', 'liquidity', 'volume', 'dex'],
    required: [],
    input: { network: 'string (optional, defaults to solana)', sort: 'string (optional)', page: 'integer (optional)' },
    properties: { network: DEFAULT_NETWORK_SCHEMA, sort: { type: 'string', enum: NETWORK_POOL_SORTS, default: NETWORK_POOL_SORTS[0] }, page: PAGE_SCHEMA },
    endpoint: 'GET /onchain/networks/{network}/pools',
    docsUrl: 'https://docs.coingecko.com/reference/top-pools-network',
  },
  {
    id: 'cg.onchain.pool_megafilter',
    name: 'Recent DEX pools by activity',
    description: 'Find recent pools on a network by maximum pool age and minimum reserve liquidity. One page, sorted by 24-hour transaction count by default. Requires CoinGecko Analyst access or above.',
    tags: ['new', 'recent', 'pool', 'pools', 'scout', 'liquidity', 'transactions', 'activity', 'solana'],
    required: [],
    input: {
      network: 'string (optional, defaults to solana)',
      sort: 'optional page order (default h24_tx_count_desc)',
      maxAgeHours: 'integer (optional, 1–168, defaults to 24)',
      minLiquidityUsd: 'integer (optional, 1–100,000,000, defaults to 25,000)',
      minVolume24hUsd: 'integer (optional, 0–100,000,000)',
      dexId: 'CoinGecko DEX identifier (optional)',
      quoteMint: 'Quote token address (optional)',
    },
    properties: { network: DEFAULT_NETWORK_SCHEMA, ...POOL_FILTER_SCHEMA, sort: { type: 'string', enum: POOL_MEGAFILTER_SORTS, default: POOL_MEGAFILTER_SORT } },
    endpoint: 'GET /onchain/pools/megafilter',
    docsUrl: 'https://docs.coingecko.com/reference/pools-megafilter',
  },
  {
    id: 'solana.rpc.mint',
    name: 'Solana mint supply and authorities',
    description: 'Read finalized SPL Token or Token-2022 mint supply, decimals, and mint and freeze authority directly from Solana RPC.',
    tags: ['solana', 'mint', 'supply', 'decimals', 'token', 'security', 'authority', 'freeze', 'rpc'],
    required: ['tokenAddress'],
    input: { tokenAddress: 'string (Solana mint)' },
    properties: { tokenAddress: { type: 'string', minLength: 32, maxLength: 44 } },
    endpoint: 'Solana RPC getAccountInfo',
    docsUrl: 'https://solana.com/docs/rpc/http/getaccountinfo',
    provider: 'solana',
  },
  {
    id: 'cn.solana.token_profile',
    name: 'Cross-source Solana token profile',
    description: 'Combine Solana mint supply and authorities with CoinGecko price, liquidity, and holder data. Identifies when the two sources disagree.',
    tags: ['solana', 'token', 'profile', 'compare', 'cross-check', 'authority', 'supply', 'liquidity', 'holders', 'market'],
    required: ['tokenAddress'],
    input: { tokenAddress: 'string (Solana mint)' },
    properties: { tokenAddress: { type: 'string', minLength: 32, maxLength: 44 } },
    endpoint: 'POST /v1/workflows/solana-token-profile',
    provider: 'tracepier',
    sourceProviders: ['coingecko', 'solana'],
    maxProviderCalls: 4,
  },
].map(({ properties, ...tool }) => ({
  provider: 'coingecko',
  maxProviderCalls: 1,
  ...tool,
  inputSchema: { type: 'object', properties, required: tool.required },
}));

const preparedTools = [
  ...MARKET_TOOLS, ...ACTIVITY_TOOLS, ...PLATFORM_SLICE_TOOLS, ...SUPPLY_TOOLS,
  ...TREASURY_TOOLS, ...AUTHORITY_ROUTE_TOOLS, ...POOL_MOVE_TOOLS, ...SWAP_QUOTE_TOOLS,
  ...(CATALOG_MODE === 'compatibility' ? POOL_WATCH_TOOLS : []),
  ...EXPANSION_TOOLS, ...SCOUT_POOL_MOVE_TOOLS, ...SOURCE_TOOLS, ...ONCHAIN_TOOLS, ...PLAYBOOK_TOOLS,
  ...(CATALOG_MODE === 'playbooks' ? RESEARCH_PLAYBOOKS : []),
];

// class separates the catalog for people and agents:
//   source   — one provider, the provider's data with typed fields, no judgement.
//   computed — TracePier math over provider data. Returns data, not a verdict.
//   playbook — two or more independent sources, cross-checked, one graded answer with evidence.
export const TOOL_CLASSES = Object.freeze(['source', 'computed', 'playbook']);
const SOURCE_PROVIDERS = new Set(['coingecko', 'solana', 'jupiter', 'raydium']);

// A Playbook that answers the question a data tool is usually called for.
const ANSWERED_BY = {
  'cg.onchain.token_info': 'pb.solana.token_safety',
  'cg.onchain.token_pools': 'pb.solana.exit_check',
  'cg.onchain.search_pools': 'pb.solana.launch_triage',
  'cg.onchain.top_pools': 'pb.solana.launch_triage',
  'cg.onchain.pool_megafilter': 'pb.solana.launch_triage',
  'solana.rpc.mint': 'pb.solana.token_safety',
  'solana.rpc.largest_token_accounts': 'pb.solana.token_safety',
  'cn.solana.token_profile': 'pb.solana.token_safety',
  'cn.solana.mint_authorities': 'pb.solana.token_safety',
  'raydium.pools_by_mint': 'pb.solana.token_safety',
  'cg.onchain.token_price': 'pb.solana.price_sanity',
  'jup.price': 'pb.solana.price_sanity',
  'cn.solana.swap_quote_check': 'pb.solana.pre_trade_check',
  'cn.solana.jupiter_quote_check': 'pb.solana.pre_trade_check',
  'cn.solana.new_pool_screen': 'pb.solana.launch_triage',
  'cn.solana.pool_move_brief': 'pb.solana.pool_move_explain',
  'cn.solana.scout_pool_move': 'pb.solana.pool_move_explain',
  'jup.lend.earn_tokens': 'pb.solana.yield_check',
  'solana.rpc.kamino_reserve': 'pb.solana.yield_check',
  'solana.rpc.stake_pool': 'pb.solana.lst_health',
  'solana.rpc.meteora_damm_v2_pools': 'pb.solana.token_safety',
  'cn.solana.wallet_snapshot': 'pb.solana.wallet_health',
  'cn.solana.wallet_event_impact': 'pb.solana.wallet_health',
  'cn.solana.batch_prices': 'pb.solana.price_sanity',
  'cn.solana.historical_price': 'pb.solana.market_outlook',
  'cn.solana.candles': 'pb.solana.market_outlook',
  'cn.solana.pool_activity': 'pb.solana.pool_move_explain',
  'cn.solana.holder_snapshot': 'pb.solana.token_safety',
  'cn.solana.supply_distribution': 'pb.solana.token_safety',
};
// Still callable under the same ID and contract, but hidden from default catalog views.
const SUPERSEDED_BY = {
  'cn.solana.mint_authorities': 'pb.solana.token_safety',
};

function toolClass(tool) {
  if (tool.kind === 'playbook') return 'playbook';
  return SOURCE_PROVIDERS.has(tool.provider) ? 'source' : 'computed';
}
const prepareById = new Map(preparedTools.map(({ id, prepare, estimateProviderCalls, providerRequirements }) => [id, { prepare, estimateProviderCalls, providerRequirements }]));
export const TOOL_DEFINITIONS = [
  ...baseDefinitions,
  ...preparedTools.map(({ prepare, estimateProviderCalls, providerRequirements, ...tool }) => tool),
].map((tool) => ({ version: 1, kind: 'tool', ...tool }))
  .map((tool) => ({
    ...tool,
    class: toolClass(tool),
    ...(ANSWERED_BY[tool.id] && { answeredBy: ANSWERED_BY[tool.id] }),
    ...(SUPERSEDED_BY[tool.id] && { supersededBy: SUPERSEDED_BY[tool.id] }),
  }));
const byId = new Map(TOOL_DEFINITIONS.map((tool) => [tool.id, tool]));

export function getToolDefinition(toolId) {
  return byId.get(toolId);
}

// Compatibility retains the production entries. Provider access is checked at quote and run time.
export function isOffered(tool) {
  return Boolean(tool) && CATALOG_CLASSES[CATALOG_MODE].includes(tool.class);
}
export const OFFERED_TOOLS = Object.freeze(TOOL_DEFINITIONS.filter(isOffered));

export function notOfferedError(tool) {
  const offer = CATALOG_MODE === 'playbooks' ? 'TracePier runs Playbooks, not single data tools.' : 'TracePier does not sell raw provider data.';
  return new AppError(`${offer} Use ${tool.answeredBy ?? 'a Playbook'} instead.`, {
    code: 'TOOL_NOT_OFFERED', status: 410, details: { toolId: tool.id, ...(tool.answeredBy && { use: tool.answeredBy }) },
  });
}

export function prepareTool(toolId, args = {}) {
  const definition = getToolDefinition(toolId);
  if (!definition) throw new AppError(`Unknown tool: ${toolId}.`, { code: 'UNKNOWN_TOOL', status: 404 });
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new AppError('arguments must be a JSON object.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  const custom = prepareById.get(toolId);
  const execute = custom ? custom.prepare(args) : prepareBaseTool(definition, args);
  const maxProviderCalls = custom?.estimateProviderCalls?.(args) ?? definition.maxProviderCalls;
  const requirements = custom?.providerRequirements?.(args)
    ?? { providers: definition.sourceProviders ?? [definition.provider], mode: 'all' };
  if (!Number.isInteger(maxProviderCalls) || maxProviderCalls < 0 || maxProviderCalls > definition.maxProviderCalls) {
    throw new Error('Registered tool returned an invalid provider-call bound.');
  }
  return {
    definition,
    maxProviderCalls,
    requirements,
    async run(client) {
      if (!client) throw new Error('Provider client is required.');
      if (definition.requiredCapability && !client[definition.requiredCapability]) {
        throw new AppError('The service required by this tool is unavailable.', { code: 'TOOL_CAPABILITY_UNAVAILABLE', status: 503 });
      }
      const result = await execute(client);
      return { toolId, ...result };
    },
  };
}

export async function executeTool(toolId, args, client) {
  return prepareTool(toolId, args).run(client);
}

function prepareBaseTool(definition, args) {
  const toolId = definition.id;
  if (toolId === 'cn.solana.token_profile') {
    const tokenAddress = validateTokenAddress(args.tokenAddress, NETWORK_DEFAULT);
    return async (client) => {
      const { runSolanaTokenProfile } = await import('./workflows/solana-token-profile.mjs');
      const data = await runSolanaTokenProfile({ tokenAddress }, client);
      return { status: data.status, data, meta: { provider: 'tracepier', fetchedAt: data.generatedAt } };
    };
  }
  if (definition.provider === 'solana') {
    const tokenAddress = validateTokenAddress(args.tokenAddress, NETWORK_DEFAULT);
    return (client) => {
      if (!client.solana) throw new AppError('Solana RPC is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
      return client.solana.getMint(tokenAddress, { toolId });
    };
  }

  let path;
  let query = {};
  switch (toolId) {
    case 'cg.onchain.token_info': {
      const network = validateNetwork(args.network || NETWORK_DEFAULT);
      const tokenAddress = validateTokenAddress(args.tokenAddress, network);
      path = `/onchain/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(tokenAddress)}/info`;
      break;
    }
    case 'cg.onchain.token_pools': {
      const network = validateNetwork(args.network || NETWORK_DEFAULT);
      const tokenAddress = validateTokenAddress(args.tokenAddress, network);
      const page = boundedInteger(args.page, { name: 'page', min: 1, max: 10, fallback: 1 });
      const sort = args.sort || TOKEN_POOL_SORTS[0];
      if (!TOKEN_POOL_SORTS.includes(sort)) throw new AppError('Unsupported pool sort value.', { code: 'INVALID_ARGUMENT', status: 400 });
      path = `/onchain/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(tokenAddress)}/pools`;
      query = { include: 'base_token,quote_token,dex', page, sort };
      break;
    }
    case 'cg.onchain.search_pools': {
      if (typeof args.query !== 'string' || args.query.trim().length < 2 || args.query.length > 128) {
        throw new AppError('query must contain between 2 and 128 characters.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const page = boundedInteger(args.page, { name: 'page', min: 1, max: 10, fallback: 1 });
      const network = args.network ? validateNetwork(args.network) : undefined;
      path = '/onchain/search/pools';
      query = { query: args.query.trim(), network, include: 'base_token,quote_token,dex', page };
      break;
    }
    case 'cg.onchain.token_price': {
      const network = validateNetwork(args.network || NETWORK_DEFAULT);
      const tokenAddress = validateTokenAddress(args.tokenAddress, network);
      path = `/onchain/simple/networks/${encodeURIComponent(network)}/token_price/${encodeURIComponent(tokenAddress)}`;
      query = {
        include_market_cap: true,
        include_24hr_vol: true,
        include_24hr_price_change: true,
        include_total_reserve_in_usd: true,
        mcap_fdv_fallback: args.mcapFdvFallback === true ? 'true' : undefined,
      };
      break;
    }
    case 'cg.onchain.top_pools': {
      const network = validateNetwork(args.network || NETWORK_DEFAULT);
      const page = boundedInteger(args.page, { name: 'page', min: 1, max: 10, fallback: 1 });
      const sort = args.sort || NETWORK_POOL_SORTS[0];
      if (!NETWORK_POOL_SORTS.includes(sort)) {
        throw new AppError('Unsupported top-pools sort value.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      path = `/onchain/networks/${encodeURIComponent(network)}/pools`;
      query = { include: 'base_token,quote_token,dex', page, sort };
      break;
    }
    case 'cg.onchain.pool_megafilter': {
      const network = validateNetwork(args.network ?? NETWORK_DEFAULT);
      const { maxAgeHours, minLiquidityUsd, dexId, quoteMint, minVolume24hUsd } = validatePoolMegafilterArgs(args, network);
      const { sort = POOL_MEGAFILTER_SORT } = args;
      if (!POOL_MEGAFILTER_SORTS.includes(sort)) {
        throw new AppError('Unsupported pool screen order.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      path = '/onchain/pools/megafilter';
      query = {
        networks: network,
        pool_created_hour_max: maxAgeHours,
        reserve_in_usd_min: minLiquidityUsd,
        page: 1,
        sort,
        include: 'base_token,quote_token,dex',
        ...(dexId === undefined ? {} : { dexes: dexId }),
        ...(quoteMint === undefined ? {} : { quote_token_addresses: quoteMint }),
        ...(minVolume24hUsd === undefined ? {} : { h24_volume_usd_min: minVolume24hUsd }),
      };
      break;
    }
    default:
      throw new AppError(`Tool is not executable: ${toolId}.`, { code: 'UNKNOWN_TOOL', status: 404 });
  }

  const parameters = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined));
  const endpoint = parameters.size ? `${path}?${parameters}` : path;
  return async (client) => {
    const result = await client.get(path, query, { toolId });
    return { data: result.data, meta: { ...result.meta, endpoint } };
  };
}
