import { WSOL } from '../solana-programs.mjs';
import { compareNumbers, compareValues, ensureKeys, FORMAT_SCHEMA, invalid, playbookResult, readFormat, round, signal } from './contract.mjs';
import { readJupiterPrices, readMint } from './sources.mjs';
import { authoritySignal, extensionSignals } from './token-safety.mjs';
import { decimal, key, rawPosition, readPools, rows, sale, quoteSignal } from './trench-market.mjs';
import { assessCall, parseCall } from './trench-call.mjs';
import { assessWave } from './trench-wave.mjs';

const CALL = 'pb.solana.check_call';
const WAVE = 'pb.solana.second_wave';
const EXIT = 'pb.solana.price_exit';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const RAW = { type: 'string', pattern: '^[1-9][0-9]{0,19}$', description: 'Exact token amount in atomic units as a decimal string, before adjusting for decimals.' };
export const TRENCH_EXAMPLES = {
  [CALL]: { query: BONK, amountRaw: '100000000000' },
  [WAVE]: {},
  [EXIT]: { tokenAddress: BONK, amountRaw: '100000000000' },
};

function playbook(id, name, description, tags, maxProviderCalls, composes, properties, required, validate, assess) {
  const requiredSourceProviders = id === EXIT ? ['jupiter', 'solana'] : ['coingecko', 'solana'];
  const schema = { ...properties, format: FORMAT_SCHEMA };
  const definition = {
    id, name, description, tags: ['playbook', 'solana', 'memecoin', 'trenching', ...tags],
    kind: 'playbook', playbookVersion: 1, provider: 'cryptonode', sourceProviders: ['coingecko', 'solana', 'jupiter'],
    requiredSourceProviders, providerRequirements: () => ({ providers: requiredSourceProviders, mode: 'all' }),
    endpoint: 'POST /v1/runs', maxProviderCalls, composes, required, examples: [TRENCH_EXAMPLES[id]],
    inputSchema: { type: 'object', properties: schema, required, additionalProperties: false },
    input: Object.fromEntries(Object.entries(schema).map(([field, meta]) => [field, meta.description])),
    prepare(input = {}) {
      ensureKeys(input, Object.keys(schema));
      const format = readFormat(input.format);
      const { format: _, ...args } = input;
      if (args.amountRaw !== undefined || id === EXIT) rawPosition(args.amountRaw);
      const request = validate(args);
      return async (client) => playbookResult(definition, { ...(await assess(client, id, request)), format });
    },
  };
  return definition;
}

function parseExit({ tokenAddress, amountRaw, slippageBps = 50 }) {
  if (!key(tokenAddress) || tokenAddress === WSOL) throw invalid('Provide a Solana mint other than wrapped SOL.');
  if (!Number.isSafeInteger(slippageBps) || slippageBps < 1 || slippageBps > 500) throw invalid('slippageBps must be an integer from 1 to 500.');
  return { tokenAddress, amountRaw, slippageBps };
}

async function assessExit(client, id, { tokenAddress, amountRaw, slippageBps }) {
  const [mint, prices, markets] = await Promise.all([
    readMint(client, tokenAddress, id), readJupiterPrices(client, [tokenAddress, WSOL], id), readPools(client, id, tokenAddress),
  ]);
  const pool = markets.data?.find((p) => p.mint === tokenAddress && p.priceUsd > 0) ?? null;
  const jup = prices.data?.get(tokenAddress);
  const sol = prices.data?.get(WSOL);
  const checks = [
    compareNumbers('priceUsd', { coingecko: pool?.priceUsd ?? null, jupiter: jup?.priced ? jup.usdPrice : null }, { tolerancePct: 5 }),
    compareValues('decimals', { solana: mint.data?.decimals ?? null, jupiter: jup?.decimals ?? null }),
  ];
  const results = await Promise.all([25, 50, 100].map(async (percent) => {
    const raw = (BigInt(amountRaw) * BigInt(percent) / 100n).toString();
    if (raw === '0') return { value: { percent, amountRaw: raw, status: 'too_small', solOut: null, minimumSol: null, route: [], priceImpactPct: null } };
    const q = await sale(client, id, tokenAddress, raw, slippageBps, 'exit_' + percent);
    const quantity = decimal(raw, mint.data?.decimals);
    const marketValue = pool && quantity ? Number(quantity) * pool.priceUsd : null;
    const value = q.value.status === 'quoted' && sol?.priced ? Number(q.value.solOut) * sol.usdPrice : null;
    const gap = marketValue > 0 && value !== null ? (value / marketValue - 1) * 100 : null;
    return { coverage: q.coverage, value: {
      ...q.value, percent, quantity,
      deltaFromPoolPct: Number.isFinite(gap) ? round(gap, 4) : null,
    } };
  }));
  const quotes = results.map((r) => r.value);
  const coverage = [mint, prices, markets, ...results].flatMap((r) => r.coverage ? [r.coverage] : []);
  const signals = [
    authoritySignal('freeze', mint.data, null), ...extensionSignals(mint.data),
    ...quotes.filter((q) => q.status !== 'too_small').map((q) => quoteSignal(q, 'exit_' + q.percent)),
  ];
  if (checks.some((c) => c.agree === false)) {
    signals.push(signal({ id: 'exit_reference_conflict', severity: 'warning', title: 'Market price or token decimals disagree across sources.', sources: ['markets', 'jupiter-price', 'solana.rpc.mint'] }));
  }
  // The router's impact field and the difference from an independent pool
  // mark can diverge. A small reported impact must not hide a large gap.
  const gapQuotes = quotes.filter(q => Math.abs(q.deltaFromPoolPct) >= 10);
  if (gapQuotes.length) signals.push(signal({
    id: 'exit_pool_gap', severity: 'warning', threshold: 10,
    title: 'One or more estimated outputs differ by at least 10% from the pool price.',
    value: gapQuotes.map(q => ({ percent: q.percent, deltaFromPoolPct: q.deltaFromPoolPct })),
    sources: ['markets', 'jupiter-price', ...gapQuotes.map(q => 'exit_' + q.percent)],
  }));
  const full = quotes[2];
  const refAvailable = checks.every(c => c.agree !== null) && sol?.priced;
  if (!refAvailable) signals.push(signal({ id: 'exit_reference_missing', severity: 'unknown', core: true,
    title: 'Could not compare sale proceeds to the pool price.', sources: ['markets', 'jupiter-price'] }));
  const complete = coverage.every((r) => r.status === 'success') && refAvailable && quotes.every((q) => ['quoted', 'too_small'].includes(q.status));
  const quantity = decimal(amountRaw, mint.data?.decimals);
  return {
    status: complete ? 'complete' : coverage.every((r) => r.status === 'failed') ? 'failed' : 'partial',
    coverage, signals, checks, subject: { network: 'solana', tokenAddress, amountRaw, slippageBps },
    summary: {
      highlights: rows({ 'Full position': quantity, 'Estimated SOL': full.status === 'quoted' ? full.solOut : full.status.replaceAll('_', ' '),
        'Minimum SOL': full.status === 'quoted' ? full.minimumSol : null, 'Tolerance': slippageBps + ' bps' }),
      quotes, pool, decimals: mint.data?.decimals ?? null, solPriceUsd: sol?.priced ? sol.usdPrice : null,
      controls: mint.data ? { freezeAuthority: mint.data.freezeAuthority, extensions: mint.data.extensions } : null,
    },
    caveats: [
      'Each size is a separate ExactIn sale into SOL. Fractions round down to whole atomic units. The quoted minimum excludes network and wallet costs.',
      'Values can change before execution. Pool reserve is total liquidity. Route availability does not prove a particular wallet can transfer.',
    ],
    details: { mint: mint.data, jupiter: jup ?? null },
  };
}

const VENUES = ['any', 'pump-fun', 'pumpswap'];
function parseWave({ venue = 'any', windowMinutes = 1, maxAgeMinutes = 120, minTradeUsd = 1, amountRaw }) {
  if (!VENUES.includes(venue)) throw invalid('Select any, pump-fun or pumpswap.');
  if (![1, 5, 15].includes(windowMinutes)) throw invalid('Choose one, five or fifteen minutes per window.');
  if (!Number.isInteger(maxAgeMinutes) || maxAgeMinutes > 1440 || maxAgeMinutes <= windowMinutes * 3) {
    throw invalid('maxAgeMinutes must cover more than three windows and be at most 1440.');
  }
  if (!Number.isFinite(minTradeUsd) || minTradeUsd < 0 || minTradeUsd > 100_000) throw invalid('minTradeUsd must be between 0 and 100000.');
  return { venue, windowMinutes, maxAgeMinutes, minTradeUsd, amountRaw: amountRaw ?? null };
}

const SOURCES = ['solana.rpc.mint', 'cn.solana.pool_activity', 'cn.solana.jupiter_quote_check'];
export const TRENCH_PLAYBOOKS = [
  playbook(CALL, 'Check This Call',
    'Check a Solana tip by mint or Pump.fun link. Resolve lookalikes, inspect launch permissions and migration, follow early buyers and compare activity since you saw it. A ticker alone returns candidates.',
    ['check this call', 'tip', 'pump.fun', 'ticker', 'creator', 'graduation', 'migration', 'am I late'], 11,
    [...SOURCES, 'cg.onchain.search_pools', 'cg.onchain.token_pools', 'cg.onchain.token_info'],
    { query: { type: 'string', minLength: 2, maxLength: 128, description: 'Solana mint, Pump.fun coin URL, or a token name or ticker to disambiguate.' },
      seenAt: { type: 'string', description: 'Optional time of the tip in UTC, e.g. 2026-12-12T05:25:12Z.' }, amountRaw: RAW },
    ['query'], parseCall, assessCall),
  playbook(WAVE, 'Find a Second Wave',
    'Scan recent SOL pairs for renewed buying after a lull. Check distinct buyers, balances, sell pressure, finality and Jupiter exit routes. Only sufficiently supported rebounds make the shortlist.',
    ['second wave', 'rebound', 'fresh buyers', 'launch', 'pump.fun', 'volume', 'activity'], 17,
    [...SOURCES, 'cg.onchain.pool_megafilter'],
    { venue: { type: 'string', enum: VENUES, default: 'any', description: 'Launch venue. Any includes Pump.fun and PumpSwap.' },
      windowMinutes: { type: 'integer', enum: [1, 5, 15], default: 1, description: 'Duration of each of three consecutive windows.' },
      maxAgeMinutes: { type: 'integer', minimum: 4, maximum: 1440, default: 120, description: 'Maximum pool age in minutes, longer than the three windows.' },
      minTradeUsd: { type: 'number', minimum: 0, maximum: 100000, default: 1, description: 'Minimum USD size of a buy counted toward a rebound.' },
      amountRaw: RAW }, [], parseWave, assessWave),
  playbook(EXIT, 'Price My Exit',
    'Price a quarter, half and all of an exact Solana token position into SOL. Compare output, slippage minimums, pool liquidity, routes and transfer controls.',
    ['price my exit', 'quarter', 'half', 'position', 'sell', 'SOL', 'ladder', 'amountRaw'], 6,
    ['solana.rpc.mint', 'cg.onchain.token_pools', 'jup.price', 'cn.solana.jupiter_quote_check'],
    { tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$', description: 'Solana mint held.' }, amountRaw: RAW,
      slippageBps: { type: 'integer', minimum: 1, maximum: 500, default: 50, description: 'Quote slippage tolerance in basis points.' } },
    ['tokenAddress', 'amountRaw'], parseExit, assessExit),
];
