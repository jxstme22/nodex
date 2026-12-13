import { RESEARCH_IDS } from './playbook-desks.mjs';
import { OFFERED_TOOLS, TOOL_DEFINITIONS } from './registry.mjs';

const ALL_CATEGORIES = [
  { id: 'playbooks', name: 'Playbooks' },
  { id: 'market', name: 'Prices & charts' },
  { id: 'pools', name: 'Pools & liquidity' },
  { id: 'tokens', name: 'Tokens & holders' },
  { id: 'wallets', name: 'Wallets & execution' },
  { id: 'assets', name: 'Assets & treasuries' },
  { id: 'yield', name: 'Lending & yield' },
];

const CATEGORY_TOOLS = {
  playbooks: [
    ...RESEARCH_IDS.filter(id => TOOL_DEFINITIONS.some(tool => tool.id === id)),
    'pb.solana.guard', 'pb.solana.token_safety', 'pb.solana.pre_trade_check', 'pb.solana.tx_preflight', 'pb.solana.transfer_preflight',
    'pb.solana.exit_check', 'pb.solana.wallet_health', 'pb.solana.launch_triage', 'pb.solana.market_outlook', 'pb.solana.price_sanity',
    'pb.solana.peg_health', 'pb.solana.lst_health', 'pb.solana.yield_check', 'pb.solana.pool_move_explain', 'pb.solana.token_safety_batch',
  ],
  market: ['cg.onchain.token_price', 'jup.price', 'cn.solana.batch_prices', 'cn.solana.historical_price', 'cn.solana.candles', 'cn.crypto.market_rotation', 'cn.crypto.daily_market_recap'],
  pools: ['cg.onchain.token_pools', 'raydium.pools_by_mint', 'solana.rpc.meteora_damm_v2_pools', 'cg.onchain.search_pools', 'cg.onchain.top_pools', 'cg.onchain.pool_megafilter', 'cn.solana.pool_activity', 'cn.solana.new_pool_screen', 'cn.solana.pool_move_brief', 'cn.solana.scout_pool_move'],
  tokens: ['cg.onchain.token_info', 'solana.rpc.mint', 'cn.solana.token_profile', 'cn.solana.holder_snapshot', 'solana.rpc.largest_token_accounts', 'cn.solana.supply_distribution', 'cn.solana.mint_authorities'],
  wallets: ['cn.solana.wallet_snapshot', 'cn.solana.swap_quote_check', 'cn.solana.jupiter_quote_check', 'cn.solana.wallet_event_impact', 'cn.solana.wallet_fill_quality'],
  assets: ['cn.solana.tokenized_asset_compare', 'cn.crypto.treasury_changes', 'cn.solana.tokenized_asset_venue_compare', 'cn.crypto.treasury_exposure'],
  yield: ['jup.lend.earn_tokens', 'solana.rpc.kamino_reserve', 'solana.rpc.stake_pool'],
};

const categoryByTool = new Map(Object.entries(CATEGORY_TOOLS).flatMap(([category, ids]) => ids.map((id) => [id, category])));
const toolsById = new Map(TOOL_DEFINITIONS.map(({ id, name }) => [id, name]));
// Rankings and shelves show only what TracePier offers. Source tools keep a category for old receipts.
const offeredIds = new Set(OFFERED_TOOLS.map(({ id }) => id));
const listedIds = (category) => CATEGORY_TOOLS[category].filter((id) => offeredIds.has(id));
export const CATALOG_CATEGORIES = ALL_CATEGORIES.filter(({ id }) => listedIds(id).length > 0);

export function catalogCategory(toolId) {
  return categoryByTool.get(toolId) ?? null;
}

export function usageRankings({ days, now, readUsage }) {
  const end = now.getTime();
  const period = days * 86_400_000;
  const window = {
    days, from: new Date(end - period).toISOString(), to: now.toISOString(),
    previousFrom: new Date(end - 2 * period).toISOString(),
  };
  const rows = readUsage?.(window) ?? [];
  const tools = rows.filter(({ toolId, runs }) => runs > 0 && offeredIds.has(toolId)).map((row) => ({
    ...row, name: toolsById.get(row.toolId), category: catalogCategory(row.toolId),
  })).sort((left, right) => right.runs - left.runs || right.calls - left.calls || left.name.localeCompare(right.name));
  const measure = (subset) => ({
    tools: subset.length,
    runs: subset.reduce((total, tool) => total + tool.runs, 0),
    calls: subset.reduce((total, tool) => total + tool.calls, 0),
  });
  const categories = CATALOG_CATEGORIES.map((category) => ({
    ...category,
    listed: listedIds(category.id).length,
    ...measure(tools.filter((tool) => tool.category === category.id)),
  }));
  return {
    status: !readUsage ? 'unavailable' : tools.length ? 'ready' : 'empty',
    window, tools, categories, totals: { catalog: OFFERED_TOOLS.length, ...measure(tools) },
  };
}
