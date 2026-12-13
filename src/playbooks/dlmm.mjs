import { pubkeyBytes } from '../solana-programs.mjs';
import { check, ensureKeys, FORMAT_SCHEMA, invalid, playbookResult, readFormat, signal } from './contract.mjs';
import { corroborate, quoteExit, readFlow, readMarket, readStates } from './dlmm-sources.mjs';
import { modelScenarios } from './dlmm-scenarios.mjs';

const EXAMPLE_POOL = 'AaCGocTxrRjqqRPsncCAYBGZJPS2faqsJzdpDizFufss';
const address = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };
const quantity = (minimum, maximum, value, description) => ({ type: 'number', minimum, maximum, default: value, description });
const capitalSol = quantity(0.001, 10000, 1, 'Budget in SOL. Discovery uses this as the sale probe notional.');
const range = {
  poolAddress: { ...address, description: 'A classic Meteora DLMM pool paired with wrapped SOL.' },
  capitalSol, widthPct: quantity(0.01, 50, 2, 'Target upward price width from center, in percent. Capped at 34 bins per side.'),
  movePct: quantity(0.1, 95, 10, 'Compare a fall, no change and a rise by this percent.'),
  costBps: quantity(0, 3000, 100, 'Assumed cost in basis points per token conversion including exit.'),
};
const binInput = { type: 'integer', minimum: -443636, maximum: 443636 };
const waiting = {
  ...range, positionAddress: { ...address, description: 'Open classic PositionV2 account, up to 70 bins. Replaces a hypothetical range and budget.' },
  lowerBin: { ...binInput, description: 'Lowest bin of the existing range, for hypothetical inventory only.' },
  upperBin: { ...binInput, description: 'Highest bin of the existing range, for hypothetical inventory only.' },
};
const scan = {
  tokenAddress: { ...address, description: 'Optional mint to find its classic DLMM pools against SOL.' },
  limit: { type: 'integer', minimum: 1, maximum: 5, default: 3, description: 'Maximum candidate pools to check.' },
  capitalSol,
};
const row = (label, value) => ({ label, value: String(value) });
const baseNotes = [
  'Classic SOL pairs only. The active price and available inventory can change between calls.',
  'The price of an exit is a Jupiter indication across available routes at 1% slippage tolerance. No transaction is sent.',
  'Fees use observed swap value times the pool base rate. Dynamic fees, protocol deductions and position share are excluded.',
  'Five-minute windows run oldest to newest. A change of side around the active price is a proxy for crossings. Fees and slippage affect trade prices.',
];
const modelNotes = [
  'Down, flat and up are hypothetical terminal prices. Each crossed bin converts at its fixed price. The active bin starts at its observed split.',
  'Modeled deposits use equal starting value per bin for Spot and illustrative linear weights for Curve and Bid-Ask. Exact SDK deposits may differ.',
  'Each swap cost comes out of available capital. Terminal SOL values include selling remaining tokens and exclude accrued or future fees, rent, rewards, network costs and failed transactions.',
  'A SOL-only waiting range starts below the current token price. Some bins may need initialization. Re-entry into a range does not guarantee trading.',
];

function prepare(definition, input) {
  const properties = definition.inputSchema.properties;
  ensureKeys(input, Object.keys(properties));
  const args = {};
  for (const name of definition.required) if (input[name] === undefined) throw invalid(name + ' is required.');
  for (const [name, schema] of Object.entries(properties)) {
    if (name === 'format') continue;
    const v = input[name] === undefined ? schema.default : input[name];
    if (v === undefined) continue;
    if (schema.type === 'string') {
      if (typeof v !== 'string' || v.length > 44 || !pubkeyBytes(v)) throw invalid(name + ' must be a Solana public key.');
    } else if (!Number.isFinite(v) || (schema.type === 'integer' && !Number.isInteger(v)) || v < schema.minimum || v > schema.maximum) {
      throw invalid(name + ' must be a ' + schema.type + ' between ' + schema.minimum + ' and ' + schema.maximum + '.');
    }
    args[name] = v;
  }
  if (definition.id === 'pb.solana.reset_or_wait') {
    if (args.positionAddress) {
      if (args.lowerBin !== undefined || args.upperBin !== undefined || input.capitalSol !== undefined ||
        args.positionAddress === args.poolAddress) throw invalid('Use a distinct positionAddress without hypothetical capital or bin bounds.');
      delete args.capitalSol;
    } else if (!(args.lowerBin <= args.upperBin && args.upperBin - args.lowerBin < 70)) {
      throw invalid('Provide a positionAddress or both ordered bin bounds spanning up to 70 bins.');
    }
  }
  const format = readFormat(input.format);
  return async client => playbookResult(definition, { ...await assess(definition, args, client), format });
}

function define(id, name, description, tags, properties, example) {
  const discovery = properties === scan;
  const required = discovery ? [] : ['poolAddress'];
  const fields = { ...properties, format: FORMAT_SCHEMA };
  const definition = {
    id: 'pb.solana.' + id, name, description, tags: ['playbook', 'solana', 'meteora', 'DLMM', 'liquidity provider', ...tags],
    kind: 'playbook', playbookVersion: 1, provider: 'cryptonode', endpoint: 'POST /v1/runs',
    sourceProviders: ['coingecko', 'solana', 'jupiter'], requiredSourceProviders: ['coingecko', 'solana'],
    sourceSelection: true, providerRequirements: () => ({ mode: 'all', providers: ['coingecko', 'solana'] }),
    maxProviderCalls: discovery ? 13 : 5,
    composes: ['cg.onchain.token_pools', 'solana.rpc.accounts', 'cn.solana.jupiter_quote_check'],
    input: Object.fromEntries(Object.entries(fields).map(([key, p]) => [key, p.description])),
    inputSchema: { type: 'object', properties: fields, required, additionalProperties: false },
    required, examples: [example], prepare: input => prepare(definition, input),
  };
  return definition;
}

export const DLMM_PLAYBOOKS = [
  define('fee_pools', 'Find Fee-Paying Pools',
    'Find classic Meteora SOL pools with repeated two-way trading. Check current liquidity and a sale quote against actual pool-specific activity. Includes estimated base fees, concentration and coverage.',
    ['pools', 'fee discovery', 'fee income', 'LPing'], scan, { limit: 3 }),
  define('compare_ranges', 'Compare Ranges',
    'Compare Spot, Curve, Bid-Ask, narrow, wide and SOL-only liquidity ranges at the same starting value. Model the inventory beyond each edge and the cost of selling.',
    ['liquidity ranges', 'one sided deposit', 'bins', 'inventory'], range, { poolAddress: EXAMPLE_POOL, capitalSol: 5 }),
  define('reset_or_wait', 'Reset or Wait?',
    'Compare waiting, recentering and withdrawing a Meteora position. Supply its position address or both existing bin bounds. See how far away the active price is and fees needed to cover a reset.',
    ['out of range', 'rebalance', 'recenter'], waiting, { poolAddress: EXAMPLE_POOL, lowerBin: -1527, upperBin: -1517 }),
  define('trade_or_lp', 'Trade, LP or Pass?',
    'Compare keeping SOL, buying spot and supplying liquidity to this classic Meteora pool. Use one budget, price scenarios and conversion costs. See the fees needed to break even.',
    ['pass', 'trade or LP', 'hold SOL', 'spot', 'impermanent loss'], range, { poolAddress: EXAMPLE_POOL, capitalSol: 5 }),
];

async function assess(definition, input, client) {
  const tool = definition.id;
  const scan = tool === 'pb.solana.fee_pools';
  const marketPage = await readMarket(client, tool, input);
  const keys = scan ? marketPage.markets.map(m => m.poolAddress) : [input.poolAddress];
  const coverage = [marketPage.coverage];
  const checks = [];
  const signals = [];
  const caveats = scan ? baseNotes : [...baseNotes, ...modelNotes];
  const exclusions = [];
  const finish = (status, summary) => ({
    subject: { network: 'solana', ...input }, status, summary, coverage, checks, signals, caveats,
    details: { markets: marketPage.markets, exclusions },
  });
  const limited = (title, status) => {
    signals.push(signal({ id: 'dlmm_coverage', severity: 'unknown', core: true, title, sources: coverage.map(item => item.id) }));
    return finish(status, { highlights: [row('Coverage', title)], pools: [], exclusions });
  };
  if (!keys.length) {
    // Preserve the cross-check even on an empty page. There is no safe account
    // to query until the index supplies an address.
    checks.push(check({ field: 'dlmm_token_mint', values: { 'pool-market': null, 'dlmm-state': null }, agree: null }));
    const missing = ['failed', 'skipped'].includes(marketPage.coverage.status);
    return limited(missing ? 'Pool discovery unavailable.' : 'No matching classic SOL pools on this page.', missing ? 'failed' : 'no_data');
  }
  const batch = await readStates(client, tool, keys, input.positionAddress);
  coverage.push(...batch.coverage);
  const approved = [];
  for (const key of keys) {
    const state = batch.states.get(key);
    const market = marketPage.markets.find(m => m.poolAddress === key);
    const local = corroborate(key, market, state?.pair);
    checks.push(...local);
    const reason = !market ? 'Market identity unavailable' : !state ? 'Unverified classic SOL pair or mint' :
      !state.pair.enabled ? 'Pool is disabled' : local[0].agree !== true ? 'Pool mints disagree' :
      !state.activeLiquiditySol ? 'Active bin liquidity unavailable' : local[1].agree !== true ? 'Price comparison missing or outside tolerance' :
      input.positionAddress && !state.position ? 'Open position missing, too wide or belongs to another pool' : null;
    if (reason) exclusions.push({ poolAddress: key, reason });
    else approved.push({ state, market });
  }
  if (!approved.length) {
    const failed = coverage.some(c => c.status === 'failed' || c.status === 'skipped');
    return limited(exclusions[0].reason, failed ? 'failed' : 'no_data');
  }
  const model = scan ? null : modelScenarios(approved[0].state.pair, approved[0].state.bins, input, approved[0].state.position);
  if (!scan && !model) return limited('The range, lock or available bin data prevents a reliable inventory comparison.', 'no_data');

  // Keep trade windows and quotes close in time. At most five pools qualify.
  const observations = await Promise.all(approved.map(async ({ state, market }, index) => {
    const { pair } = state;
    const tokens = model?.currentToken ?? input.capitalSol / pair.spot;
    const [flow, exit] = await Promise.all([
      readFlow(client, tool, market, pair, index),
      tokens > 0 ? quoteExit(client, tool, pair, tokens, 'sale-' + index, model?.currentTokenRaw) : null,
    ]);
    return { state, market, flow, exit };
  }));
  const pools = observations.map(({ state, market, flow, exit }) => {
    const { pair, slot, activeLiquiditySol } = state;
    coverage.push(flow.coverage);
    if (exit) coverage.push(exit.coverage);
    return {
      name: market.name, poolAddress: market.poolAddress, tokenAddress: pair.tokenAddress, slot,
      activeId: pair.activeId, binStep: pair.binStep, priceSol: pair.spot, activeLiquiditySol, reserveUsd: market.reserveUsd,
      baseFeeBps: pair.baseFeeBps, snapshotFeeBps: pair.snapshotFeeBps, protocolShareBps: pair.protocolShareBps,
      swaps: null, volumeUsd: null, baseFeeEstimateUsd: null, ...flow.flow,
      exit: exit?.quote ?? { status: 'already_sol' },
    };
  });
  pools.sort((a, b) => (b.twoWayWindows ?? -1) - (a.twoWayWindows ?? -1) ||
    (b.baseFeeEstimateUsd ?? -1) - (a.baseFeeEstimateUsd ?? -1));
  const first = pools[0];
  const partial = exclusions.length > 0 || pools.some(p => p.truncated || p.omitted || p.swaps === null ||
    p.exit.status === 'unavailable' || p.exit.status === 'no_route');
  const sources = coverage.map(c => c.id);
  signals.push(signal({ id: 'dlmm_coverage', severity: partial ? 'unknown' : 'info', core: true, sources,
    title: partial ? 'Some candidates, trade windows or sale quotes are incomplete.' : 'The enabled pools match CoinGecko by mint and price.' }));
  if (pools.some(p => p.exit.status === 'no_route')) signals.push(signal({
    id: 'dlmm_route', severity: 'warning', title: 'At least one sale probe had no Jupiter route.', sources,
  }));
  if (pools.some(p => Math.abs(p.exit.differenceBps ?? 0) > 500)) signals.push(signal({
    id: 'dlmm_quote_spread', severity: 'warning', title: 'At least one sale quote differs from its pool mark by more than 5%.', sources,
  }));
  if (first.twoWayWindows === 0) signals.push(signal({ id: 'dlmm_one_way', severity: 'warning', sources,
    title: 'No observed five-minute window for the leading pool had both buys and sells.' }));
  if (model?.widthCapped) signals.push(signal({ id: 'dlmm_width_capped', severity: 'warning', sources,
    title: 'The requested width exceeds the single-position model. See the actual bin bounds.' }));
  if (model?.inRange === false) signals.push(signal({ id: 'dlmm_out_of_range', severity: 'info', sources,
    title: 'The price is outside the supplied range.', value: model.reentryMovePct }));
  const summary = { pools, exclusions, examined: marketPage.examined, highlights: [] };
  if (scan) {
    summary.highlights = [
      row('Verified pools', pools.length + ' of ' + keys.length), row('Most two-way windows', first.name),
      row('Two-way activity', (first.twoWayWindows ?? 'Unknown') + ' / 3 windows'),
      row('Active bin', first.activeLiquiditySol + ' SOL'),
    ];
  } else {
    Object.assign(summary, model);
    const baseline = [row('Pool', first.name), row('Capital', model.capitalSol + ' SOL')];
    if (tool === 'pb.solana.compare_ranges') {
      delete summary.options;
      summary.highlights = [...baseline, row('Active bin', first.activeId), row('Bin step', first.binStep + ' bps')];
    } else if (tool === 'pb.solana.reset_or_wait') {
      summary.highlights = [...baseline, row('To re-enter', model.reentryMovePct + '%'), row('Recenter swap', model.options[1].swapSol + ' SOL')];
    } else {
      delete summary.ranges;
      summary.highlights = [...baseline, row('Price scenarios', '±' + input.movePct + '%'), row('Fees to match SOL at flat price', model.lpFeesToMatchSol.flatSol + ' SOL')];
    }
  }
  return finish(partial ? 'partial' : 'complete', summary);
}
