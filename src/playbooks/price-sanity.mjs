import { validateTokenAddress } from '../validation.mjs';
import { compareNumbers, ensureKeys, invalid, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { attempt, bps, fromRaw, readCoinGeckoPrice, readJupiterPrices, readMint, readQuote, skipped, SLOT_SECONDS, toRaw, USDC, USDT } from './sources.mjs';
import { TOKEN_SAFETY_THRESHOLDS } from './token-safety.mjs';

export const PRICE_SANITY_ID = 'pb.solana.price_sanity';
const SIZE = { min: 10, max: 100_000, default: 1_000 };

// Thresholds are returned with every signal so agents can apply their own policy.
export const PRICE_SANITY_THRESHOLDS = Object.freeze({
  sourceSpreadPct: { warning: 2, critical: 10 },
  roundTripBps: { warning: 200, critical: 1_000 },
  buyPremiumBps: { warning: 300, critical: 1_000 },
  jupiterPriceAgeSeconds: { warning: 300, critical: 3_600 },
  lastTradeAgeSeconds: { warning: 3_600, critical: 86_400 },
  liquidityUsd: TOKEN_SAFETY_THRESHOLDS.liquidityUsd,
});

function graded(id, value, { warning, critical }, title, sources, extra = {}) {
  if (value === null) return signal({ id, severity: 'unknown', title, sources, ...extra });
  const severity = value >= critical ? 'critical' : value >= warning ? 'warning' : 'ok';
  return signal({ id, severity, title, value, threshold: { warning, critical }, sources, ...extra });
}

export async function assessPriceSanity({ tokenAddress, sizeUsd }, client) {
  const toolId = PRICE_SANITY_ID;
  const counter = tokenAddress === USDC ? USDT : USDC;
  const [jupiter, coingecko, slot] = await Promise.all([
    readJupiterPrices(client, [tokenAddress, counter], toolId),
    readCoinGeckoPrice(client, tokenAddress, toolId),
    client.solana?.getSlot
      ? attempt({ id: 'solana-slot', provider: 'solana' }, () => client.solana.getSlot({ toolId }))
      : skipped({ id: 'solana-slot', provider: 'solana' }, 'not_configured'),
  ]);
  const tokenPrice = jupiter.data?.get(tokenAddress);
  const counterPrice = jupiter.data?.get(counter);
  const counterUsd = counterPrice?.priced ? counterPrice.usdPrice : 1;
  const listedUsd = tokenPrice?.priced ? tokenPrice.usdPrice : coingecko.data?.priceUsd ?? null;

  // Decimals come from Jupiter; read the mint only when Jupiter could not price the token.
  let decimals = tokenPrice?.decimals ?? null;
  let mint = null;
  if (decimals === null) {
    mint = await readMint(client, tokenAddress, toolId);
    decimals = mint.data?.decimals ?? null;
  }

  const counterDecimals = 6;
  const buyAmount = toRaw(sizeUsd / counterUsd, counterDecimals);
  const sellAmount = listedUsd && decimals !== null ? toRaw(sizeUsd / listedUsd, decimals) : null;
  const [buy, sell] = await Promise.all([
    buyAmount ? readQuote(client, { inputMint: counter, outputMint: tokenAddress, amount: buyAmount, slippageBps: 100 }, toolId, 'jupiter-quote-buy')
      : skipped({ id: 'jupiter-quote-buy', provider: 'jupiter' }, 'no_amount'),
    sellAmount ? readQuote(client, { inputMint: tokenAddress, outputMint: counter, amount: sellAmount, slippageBps: 100 }, toolId, 'jupiter-quote-sell')
      : skipped({ id: 'jupiter-quote-sell', provider: 'jupiter' }, decimals === null ? 'decimals_unknown' : 'reference_price_unavailable'),
  ]);

  // USD per token implied by each executable quote.
  const buyTokens = buy.data && decimals !== null ? fromRaw(buy.data.outAmount, decimals) : null;
  const buyUsd = buyTokens ? round((fromRaw(buy.data.inAmount, counterDecimals) * counterUsd) / buyTokens, 12) : null;
  const sellTokens = sell.data && decimals !== null ? fromRaw(sell.data.inAmount, decimals) : null;
  const sellUsd = sellTokens ? round((fromRaw(sell.data.outAmount, counterDecimals) * counterUsd) / sellTokens, 12) : null;
  const midUsd = buyUsd !== null && sellUsd !== null ? (buyUsd + sellUsd) / 2 : buyUsd ?? sellUsd;
  const roundTripBps = buyUsd !== null && sellUsd !== null && midUsd ? round(((buyUsd - sellUsd) / midUsd) * 10_000, 1) : null;

  const prices = {
    jupiter: tokenPrice?.priced ? tokenPrice.usdPrice : null,
    coingecko: coingecko.data?.priceUsd ?? null,
    executableMid: midUsd === null ? null : round(midUsd, 12),
  };
  const spread = compareNumbers('priceUsd', prices, { tolerancePct: PRICE_SANITY_THRESHOLDS.sourceSpreadPct.warning, note: 'Jupiter and CoinGecko listed prices versus the midpoint of a live buy and sell quote.' });
  const answered = Object.values(prices).filter((value) => value !== null).length;

  const sources = { jupiter: 'jupiter-price', coingecko: 'coingecko-price', buy: 'jupiter-quote-buy', sell: 'jupiter-quote-sell', slot: 'solana-slot' };
  const signals = [];
  signals.push(answered < 2
    ? signal({ id: 'source_spread', core: true, severity: 'unknown', title: `Only ${answered} price source answered, so prices could not be cross-checked.`, sources: Object.values(sources).slice(0, 4) })
    : graded('source_spread', spread.spreadPct, PRICE_SANITY_THRESHOLDS.sourceSpreadPct,
      `${answered} price sources are within ${spread.spreadPct}% of each other.`, [sources.jupiter, sources.coingecko, sources.buy, sources.sell], { core: true }));

  for (const [side, quote] of [['buy', buy], ['sell', sell]]) {
    if (quote.coverage.status === 'unavailable') {
      signals.push(signal({ id: `${side}_route`, severity: 'critical', title: `Jupiter found no route to ${side} $${sizeUsd} of this token.`, value: sizeUsd, sources: [sources[side]] }));
    }
  }
  if (roundTripBps !== null) {
    signals.push(graded('round_trip_cost', roundTripBps, PRICE_SANITY_THRESHOLDS.roundTripBps,
      `Buying then selling $${sizeUsd} would cost about ${roundTripBps} bps in spread and price impact.`, [sources.buy, sources.sell]));
  }
  const reference = prices.jupiter ?? prices.coingecko;
  const buyPremium = buyUsd !== null && reference ? bps(buyUsd, reference) : null;
  if (buyPremium !== null) {
    signals.push(graded('buy_premium', Math.max(buyPremium, 0), PRICE_SANITY_THRESHOLDS.buyPremiumBps,
      `A $${sizeUsd} buy pays ${buyPremium} bps versus the listed price.`, [sources.buy, prices.jupiter ? sources.jupiter : sources.coingecko]));
  }

  const ageSeconds = tokenPrice?.blockId && slot.data ? Math.max(0, Math.round((slot.data.slot - tokenPrice.blockId) * SLOT_SECONDS)) : null;
  if (tokenPrice?.priced) {
    signals.push(graded('jupiter_price_age', ageSeconds, PRICE_SANITY_THRESHOLDS.jupiterPriceAgeSeconds,
      ageSeconds === null ? 'The age of Jupiter’s price could not be measured.' : `Jupiter’s price was computed about ${ageSeconds} seconds ago.`, [sources.jupiter, sources.slot]));
  }
  const lastTradeAge = coingecko.data?.lastTradeAt ? Math.max(0, Math.round((Date.now() - Date.parse(coingecko.data.lastTradeAt)) / 1_000)) : null;
  if (coingecko.data) {
    signals.push(graded('last_trade_age', lastTradeAge, PRICE_SANITY_THRESHOLDS.lastTradeAgeSeconds,
      lastTradeAge === null ? 'CoinGecko did not report a last trade time.' : `CoinGecko’s last observed trade was ${lastTradeAge} seconds ago.`, [sources.coingecko]));
  }
  const liquidity = tokenPrice?.liquidityUsd ?? null;
  if (liquidity !== null) {
    const { critical, warning } = PRICE_SANITY_THRESHOLDS.liquidityUsd;
    signals.push(signal({
      id: 'liquidity', severity: liquidity < critical ? 'critical' : liquidity < warning ? 'warning' : 'ok',
      title: `Jupiter reports ${Math.round(liquidity)} USD of liquidity behind this price.`, value: round(liquidity), threshold: { critical, warning }, sources: [sources.jupiter],
    }));
  }
  if (counterPrice?.priced && Math.abs(bps(counterPrice.usdPrice, 1)) >= 50) {
    signals.push(signal({ id: 'counter_off_peg', severity: 'warning', title: `The quote currency is ${counterPrice.usdPrice} USD, so quote prices were adjusted by it.`, value: counterPrice.usdPrice, sources: [sources.jupiter] }));
  }

  const coverage = [jupiter, coingecko, slot, ...(mint ? [mint] : []), buy, sell].map(({ coverage: item }) => item);
  const status = answered === 0 ? 'failed' : coverage.every(({ status: state }) => state === 'success') && answered === 3 ? 'complete' : 'partial';
  return {
    status,
    subject: { network: 'solana', tokenAddress, sizeUsd, quoteCurrency: counter },
    summary: {
      prices: { ...prices, buyUsd, sellUsd },
      spreadPct: spread.spreadPct ?? null,
      roundTripBps,
      buyPremiumBps: buyPremium,
      jupiterPriceAgeSeconds: ageSeconds,
      lastTradeAgeSeconds: lastTradeAge,
      liquidityUsd: liquidity === null ? null : round(liquidity),
      priceChange24hPct: tokenPrice?.priceChange24hPct === undefined || tokenPrice?.priceChange24hPct === null ? null : round(tokenPrice.priceChange24hPct),
      decimals,
    },
    signals,
    checks: [spread],
    coverage,
    caveats: [
      'Listed prices are each provider’s own aggregate. The executable midpoint comes from two Jupiter ExactIn quotes at the requested size.',
      'Price age converts slots to seconds at about 0.4 seconds per slot.',
      `Quotes are priced in ${counter === USDC ? 'USDC' : 'USDT'} and converted to USD with Jupiter’s price for it.`,
    ],
    details: { jupiter: jupiter.data ? Object.fromEntries(jupiter.data) : null, coingecko: coingecko.data, quotes: { buy: buy.data, sell: sell.data }, slot: slot.data, mint: mint?.data ?? null },
  };
}

export const PRICE_SANITY = {
  id: PRICE_SANITY_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Price Sanity Check',
  description: 'Can you trust this Solana token’s price right now? Compares Jupiter’s and CoinGecko’s listed prices with a live Jupiter buy and sell at your size, and reports the spread between sources, round-trip cost, price age, and liquidity behind the price.',
  tags: ['playbook', 'solana', 'price', 'price check', 'trust', 'oracle', 'stale', 'spread', 'jupiter', 'coingecko', 'is this price right', 'manipulation'],
  provider: 'cryptonode',
  sourceProviders: ['jupiter', 'coingecko', 'solana'],
  requiredSourceProviders: ['jupiter'],
  sourceSelection: true,
  maxProviderCalls: 6,
  endpoint: 'POST /v1/runs',
  required: ['tokenAddress'],
  input: { tokenAddress: 'string (Solana mint)', sizeUsd: `number ${SIZE.min}–${SIZE.max} (optional, default ${SIZE.default})`, format: 'compact (default) or full' },
  examples: [{ tokenAddress: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', sizeUsd: 1000 }],
  inputSchema: {
    type: 'object',
    properties: {
      tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      sizeUsd: { type: 'number', minimum: SIZE.min, maximum: SIZE.max, default: SIZE.default },
      format: FORMAT_SCHEMA,
    },
    required: ['tokenAddress'], additionalProperties: false,
  },
  composes: ['jup.price', 'cg.onchain.token_price', 'cn.solana.jupiter_quote_check', 'solana.rpc.mint'],
  providerRequirements: () => ({ mode: 'all', providers: ['jupiter'] }),
  prepare(input) {
    ensureKeys(input, ['tokenAddress', 'sizeUsd', 'format']);
    const tokenAddress = validateTokenAddress(input.tokenAddress, 'solana');
    const sizeUsd = input.sizeUsd ?? SIZE.default;
    if (typeof sizeUsd !== 'number' || !Number.isFinite(sizeUsd) || sizeUsd < SIZE.min || sizeUsd > SIZE.max) {
      throw invalid(`sizeUsd must be a number from ${SIZE.min} to ${SIZE.max}.`);
    }
    const format = readFormat(input.format);
    return async (client) => playbookResult(PRICE_SANITY, { ...(await assessPriceSanity({ tokenAddress, sizeUsd }, client)), format });
  },
};
