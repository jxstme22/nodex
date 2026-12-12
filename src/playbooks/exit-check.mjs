import { validateTokenAddress } from '../validation.mjs';
import { compareNumbers, ensureKeys, invalid, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { bps, fromRaw, readCoinGeckoPrice, readJupiterPrices, readMint, readQuote, skipped, toRaw, USDC } from './sources.mjs';
import { extensionSignals } from './token-safety.mjs';

export const EXIT_CHECK_ID = 'pb.solana.exit_check';
const WSOL = 'So11111111111111111111111111111111111111112';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SIZE = { min: 10, max: 1_000_000, default: 1_000 };
const PROBE_FRACTION = 0.01;
const PROBE_MIN_USD = 5;

export const EXIT_CHECK_THRESHOLDS = Object.freeze({
  exitCostBps: { warning: 300, critical: 1_000 },
  sizeSlippageBps: { warning: 200, critical: 800 },
  sizeShareOfLiquidityPct: { warning: 10, critical: 50 },
  lastTradeHours: { warning: 24 },
  sourceSpreadPct: 5,
});

function graded(id, value, { warning, critical }, title, sources, extra = {}) {
  if (value === null) return signal({ id, severity: 'unknown', title, sources, ...extra });
  return signal({ id, severity: value >= critical ? 'critical' : value >= warning ? 'warning' : 'ok', title, value, threshold: { warning, critical }, sources, ...extra });
}

export async function assessExit({ tokenAddress, sizeUsd, amount, exitTo }, client) {
  const toolId = EXIT_CHECK_ID;
  const exitMint = exitTo === 'SOL' ? WSOL : USDC;
  const [prices, coingecko, mint] = await Promise.all([
    readJupiterPrices(client, [tokenAddress, exitMint], toolId),
    readCoinGeckoPrice(client, tokenAddress, toolId),
    readMint(client, tokenAddress, toolId),
  ]);
  const tokenPrice = prices.data?.get(tokenAddress);
  const exitPrice = prices.data?.get(exitMint);
  const listedUsd = tokenPrice?.priced ? tokenPrice.usdPrice : coingecko.data?.priceUsd ?? null;
  const decimals = mint.data?.decimals ?? tokenPrice?.decimals ?? null;
  const exitDecimals = exitMint === USDC ? 6 : 9;
  const exitUsd = exitPrice?.priced ? exitPrice.usdPrice : exitMint === USDC ? 1 : null;
  const tokens = amount ?? (listedUsd ? sizeUsd / listedUsd : null);
  const notionalUsd = amount !== null && listedUsd ? amount * listedUsd : sizeUsd;

  const quoteAt = async (id, quantity) => {
    const raw = decimals === null || quantity === null ? null : toRaw(quantity, decimals);
    if (!raw) return { quantity, quote: skipped({ id, provider: 'jupiter' }, decimals === null ? 'decimals_unknown' : 'price_unknown'), receivedUsd: null, rateUsd: null };
    const quote = await readQuote(client, { inputMint: tokenAddress, outputMint: exitMint, amount: raw, slippageBps: 100 }, toolId, id);
    const received = quote.data && exitUsd !== null ? fromRaw(quote.data.outAmount, exitDecimals) * exitUsd : null;
    return { quantity, quote, receivedUsd: received, rateUsd: received === null ? null : received / quantity };
  };
  const probeQuantity = tokens === null ? null : Math.max(tokens * PROBE_FRACTION, listedUsd ? PROBE_MIN_USD / listedUsd : 0);
  const [full, probe] = await Promise.all([quoteAt('jupiter-exit', tokens), quoteAt('jupiter-exit-probe', probeQuantity)]);

  const signals = [];
  if (full.quote.coverage.status === 'unavailable') {
    signals.push(signal({ id: 'exit_route', core: true, severity: 'critical', title: `Jupiter found no route to sell this size into ${exitTo}.`, value: round(notionalUsd), sources: ['jupiter-exit'] }));
  } else if (full.rateUsd === null) {
    signals.push(signal({ id: 'exit_route', core: true, severity: 'unknown', title: 'The exit could not be quoted.', sources: ['jupiter-exit'] }));
  } else {
    signals.push(signal({ id: 'exit_route', core: true, severity: 'ok', title: `Jupiter routes the sale through ${full.quote.data.route.length} hop${full.quote.data.route.length === 1 ? '' : 's'} into ${exitTo}.`, value: full.quote.data.route.map(({ label }) => label).filter(Boolean), sources: ['jupiter-exit'] }));
  }
  const exitCost = full.rateUsd !== null && listedUsd ? -bps(full.rateUsd, listedUsd) : null;
  signals.push(graded('exit_cost', exitCost, EXIT_CHECK_THRESHOLDS.exitCostBps,
    exitCost === null ? 'Exit cost versus the listed price could not be measured.' : `Selling ${round(notionalUsd)} USD returns ${round(full.receivedUsd)} USD, ${exitCost} bps below the listed price.`,
    ['jupiter-exit', tokenPrice?.priced ? 'jupiter-price' : 'coingecko-price']));
  const slippage = full.rateUsd !== null && probe.rateUsd !== null ? Math.max(0, -bps(full.rateUsd, probe.rateUsd)) : null;
  if (slippage !== null) {
    signals.push(graded('size_slippage', slippage, EXIT_CHECK_THRESHOLDS.sizeSlippageBps,
      `Your size gets ${slippage} bps less per token than a small sale, which is the price impact of your size.`, ['jupiter-exit', 'jupiter-exit-probe']));
  }
  const liquidity = tokenPrice?.priced ? tokenPrice.liquidityUsd : null;
  if (liquidity) {
    const share = round((notionalUsd / liquidity) * 100);
    signals.push(graded('size_vs_liquidity', share, EXIT_CHECK_THRESHOLDS.sizeShareOfLiquidityPct,
      `Your position is ${share}% of the ${Math.round(liquidity)} USD liquidity Jupiter reports.`, ['jupiter-price']));
  }
  if (mint.data) {
    signals.push(mint.data.freezeAuthority
      ? signal({ id: 'freeze_authority', severity: 'warning', title: 'The issuer can freeze token accounts, which would stop you selling.', value: mint.data.freezeAuthority, sources: ['solana.rpc.mint'] })
      : signal({ id: 'freeze_authority', severity: 'ok', title: 'Freeze authority is revoked.', sources: ['solana.rpc.mint'] }));
    if (mint.data.program === TOKEN_2022) signals.push(...extensionSignals(mint.data));
  }
  const lastTrade = coingecko.data?.lastTradeAt ? round((Date.now() - Date.parse(coingecko.data.lastTradeAt)) / 3_600_000) : null;
  if (lastTrade !== null && lastTrade >= EXIT_CHECK_THRESHOLDS.lastTradeHours.warning) {
    signals.push(signal({ id: 'last_trade_age', severity: 'warning', title: `The last trade CoinGecko saw was ${lastTrade} hours ago. Quotes may not hold.`, value: lastTrade, threshold: EXIT_CHECK_THRESHOLDS.lastTradeHours, sources: ['coingecko-price'] }));
  }
  const priceCheck = compareNumbers('priceUsd', {
    jupiter: tokenPrice?.priced ? tokenPrice.usdPrice : null,
    coingecko: coingecko.data?.priceUsd ?? null,
    executable: probe.rateUsd === null ? null : round(probe.rateUsd, 10),
  }, { tolerancePct: EXIT_CHECK_THRESHOLDS.sourceSpreadPct, note: 'Listed prices versus the rate a small Jupiter sale gets.' });
  if (priceCheck.agree === false) {
    signals.push(signal({ id: 'sources_disagree', severity: 'warning', title: `Price sources differ by ${priceCheck.spreadPct}%. A listed price may be stale.`, value: priceCheck.spreadPct, threshold: { warning: EXIT_CHECK_THRESHOLDS.sourceSpreadPct }, sources: ['jupiter-price', 'coingecko-price', 'jupiter-exit-probe'] }));
  }

  const coverage = [prices, coingecko, mint, full.quote, probe.quote].map(({ coverage: item }) => item);
  const status = full.rateUsd === null && full.quote.coverage.status !== 'unavailable' ? (listedUsd === null ? 'failed' : 'partial')
    : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  return {
    status,
    subject: { network: 'solana', tokenAddress, exitTo, ...(amount !== null ? { amount } : { sizeUsd }) },
    summary: {
      listedPriceUsd: listedUsd,
      position: { tokens: tokens === null ? null : round(tokens, 6), notionalUsd: round(notionalUsd) },
      exit: {
        receivedUsd: full.receivedUsd === null ? null : round(full.receivedUsd), rateUsd: full.rateUsd === null ? null : round(full.rateUsd, 10),
        costBps: exitCost, sizeSlippageBps: slippage, route: full.quote.data?.route.map(({ label }) => label) ?? null,
        minimumReceivedRaw: full.quote.data?.otherAmountThreshold ?? null,
      },
      liquidityUsd: liquidity === null ? null : round(liquidity),
      controls: mint.data ? { freezeAuthority: mint.data.freezeAuthority, program: mint.data.program, extensions: (mint.data.extensions ?? []).map(({ type }) => type) } : null,
      lastTradeAt: coingecko.data?.lastTradeAt ?? null,
    },
    signals,
    checks: [priceCheck],
    coverage,
    caveats: [
      `Exit is a Jupiter ExactIn quote into ${exitTo} with 1% slippage tolerance. A quote is an indication, not an executed price.`,
      'Size slippage compares your size with a sale of about 1% of it.',
    ],
    details: { jupiter: prices.data ? Object.fromEntries(prices.data) : null, coingecko: coingecko.data, mint: mint.data, quotes: { full: full.quote.data, probe: probe.quote.data } },
  };
}

export const EXIT_CHECK = {
  id: EXIT_CHECK_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Exit Check',
  description: 'Can you sell this Solana token at your size? Quotes your exit on Jupiter into USDC or SOL, measures the cost against the listed price and the extra slippage of your size, compares listed prices from Jupiter and CoinGecko, and reads the controls that could block a sale: freeze authority, transfer fees, hooks, and pauses.',
  tags: ['playbook', 'solana', 'exit', 'sell', 'liquidity', 'slippage', 'price impact', 'can i sell', 'honeypot', 'freeze', 'position size'],
  provider: 'cryptonode',
  sourceProviders: ['jupiter', 'coingecko', 'solana'],
  requiredSourceProviders: ['jupiter'],
  sourceSelection: true,
  maxProviderCalls: 5,
  endpoint: 'POST /v1/runs',
  required: ['tokenAddress'],
  input: {
    tokenAddress: 'string (Solana mint you hold)',
    sizeUsd: `position size in USD, ${SIZE.min}–${SIZE.max} (default ${SIZE.default})`,
    amount: 'position size in token units (instead of sizeUsd)',
    exitTo: 'USDC (default) or SOL',
    format: 'compact (default) or full',
  },
  examples: [{ tokenAddress: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', sizeUsd: 5000 }],
  inputSchema: {
    type: 'object',
    properties: {
      tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      sizeUsd: { type: 'number', minimum: SIZE.min, maximum: SIZE.max, default: SIZE.default },
      amount: { type: 'number', exclusiveMinimum: 0, maximum: 1e15 },
      exitTo: { type: 'string', enum: ['USDC', 'SOL'], default: 'USDC' },
      format: FORMAT_SCHEMA,
    },
    required: ['tokenAddress'], additionalProperties: false,
  },
  composes: ['jup.price', 'cg.onchain.token_price', 'solana.rpc.mint', 'cn.solana.jupiter_quote_check'],
  providerRequirements: () => ({ mode: 'all', providers: ['jupiter'] }),
  prepare(input) {
    ensureKeys(input, ['tokenAddress', 'sizeUsd', 'amount', 'exitTo', 'format']);
    const tokenAddress = validateTokenAddress(input.tokenAddress, 'solana');
    if (input.sizeUsd !== undefined && input.amount !== undefined) throw invalid('Provide sizeUsd or amount, not both.');
    const sizeUsd = input.sizeUsd ?? SIZE.default;
    if (typeof sizeUsd !== 'number' || !Number.isFinite(sizeUsd) || sizeUsd < SIZE.min || sizeUsd > SIZE.max) throw invalid(`sizeUsd must be ${SIZE.min}–${SIZE.max}.`);
    const amount = input.amount ?? null;
    if (amount !== null && (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 1e15)) throw invalid('amount must be a positive number of tokens.');
    const exitTo = input.exitTo ?? 'USDC';
    if (!['USDC', 'SOL'].includes(exitTo)) throw invalid('exitTo must be USDC or SOL.');
    if ((tokenAddress === USDC && exitTo === 'USDC') || (tokenAddress === WSOL && exitTo === 'SOL')) throw invalid('Choose an exit asset different from the token.');
    const format = readFormat(input.format);
    return async (client) => playbookResult(EXIT_CHECK, { ...(await assessExit({ tokenAddress, sizeUsd, amount, exitTo }, client)), format });
  },
};
