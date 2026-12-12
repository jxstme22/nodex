import { validateTokenAddress } from '../validation.mjs';
import { compareNumbers, ensureKeys, invalid, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { bps, fromRaw, readCoinGeckoPrice, readJupiterPrices, readMint, readQuote, skipped, toRaw, USDC, USDT } from './sources.mjs';

export const PEG_HEALTH_ID = 'pb.solana.peg_health';
const SIZES = { min: 100, max: 5_000_000, default: [10_000, 100_000], maxCount: 3 };
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export const PEG_HEALTH_THRESHOLDS = Object.freeze({
  pegDeviationBps: { warning: 50, critical: 200 },
  exitDiscountBps: { warning: 50, critical: 200 },
  sourceSpreadPct: 0.5,
  liquidityUsd: { critical: 100_000, warning: 1_000_000 },
});

function pegSignal(id, deviation, title, sources, extra = {}) {
  if (deviation === null) return signal({ id, severity: 'unknown', title, sources, ...extra });
  const { warning, critical } = PEG_HEALTH_THRESHOLDS.pegDeviationBps;
  const size = Math.abs(deviation);
  return signal({ id, severity: size >= critical ? 'critical' : size >= warning ? 'warning' : 'ok', title, value: deviation, threshold: { warning, critical }, sources, ...extra });
}

// Issuer controls are expected for fiat-backed stablecoins, so they are reported, not penalized.
function issuerSignals(mint) {
  if (!mint) return [];
  const signals = [];
  const controls = [mint.mintAuthority && 'mint', mint.freezeAuthority && 'freeze'].filter(Boolean);
  signals.push(signal({
    id: 'issuer_controls', severity: 'info',
    title: controls.length ? `The issuer keeps ${controls.join(' and ')} authority. That is normal for issuer-backed stablecoins and lets the issuer mint or freeze.` : 'Mint and freeze authority are revoked.',
    value: { mintAuthority: mint.mintAuthority, freezeAuthority: mint.freezeAuthority }, sources: ['solana.rpc.mint'],
  }));
  if (mint.program !== TOKEN_2022) return signals;
  for (const extension of mint.extensions ?? []) {
    if (extension.type === 'transferFeeConfig' && extension.feeBps) {
      signals.push(signal({ id: 'transfer_fee', severity: 'warning', title: `Each transfer pays a ${extension.feeBps / 100}% fee, which cuts the value you can exit with.`, value: extension.feeBps, sources: ['solana.rpc.mint'] }));
    } else if (extension.type === 'pausableConfig' && extension.paused) {
      signals.push(signal({ id: 'transfers_paused', severity: 'critical', title: 'The issuer has paused all transfers.', value: true, sources: ['solana.rpc.mint'] }));
    } else if (['permanentDelegate', 'pausableConfig', 'transferHook', 'defaultAccountState'].includes(extension.type)) {
      signals.push(signal({ id: `ext_${extension.type}`, severity: 'info', title: `Token-2022 ${extension.type} is enabled, a common compliance control for regulated stablecoins.`, sources: ['solana.rpc.mint'] }));
    }
  }
  return signals;
}

export async function assessPegHealth({ tokenAddress, sizesUsd }, client) {
  const toolId = PEG_HEALTH_ID;
  const counter = tokenAddress === USDC ? USDT : USDC;
  const counterSymbol = counter === USDC ? 'USDC' : 'USDT';
  const [jupiter, coingecko, mint] = await Promise.all([
    readJupiterPrices(client, [tokenAddress, counter], toolId),
    readCoinGeckoPrice(client, tokenAddress, toolId),
    readMint(client, tokenAddress, toolId),
  ]);
  const tokenPrice = jupiter.data?.get(tokenAddress);
  const counterPrice = jupiter.data?.get(counter);
  const counterUsd = counterPrice?.priced ? counterPrice.usdPrice : 1;
  const decimals = mint.data?.decimals ?? tokenPrice?.decimals ?? null;

  const exits = await Promise.all(sizesUsd.map(async (sizeUsd) => {
    const id = `jupiter-exit-${sizeUsd}`;
    const amount = decimals === null ? null : toRaw(sizeUsd, decimals);
    const quote = amount
      ? await readQuote(client, { inputMint: tokenAddress, outputMint: counter, amount, slippageBps: 50 }, toolId, id)
      : skipped({ id, provider: 'jupiter' }, 'decimals_unknown');
    const received = quote.data ? fromRaw(quote.data.outAmount, 6) * counterUsd : null;
    const rate = received === null ? null : received / sizeUsd;
    return { sizeUsd, quote, rate, deviationBps: rate === null ? null : bps(rate, 1), priceImpactPct: quote.data?.priceImpactPct ?? null };
  }));

  const listed = { jupiter: tokenPrice?.priced ? tokenPrice.usdPrice : null, coingecko: coingecko.data?.priceUsd ?? null };
  // The peg signal uses the listed price furthest from 1 USD, so one stale source cannot hide a depeg.
  const listedValues = Object.entries(listed).filter(([, value]) => value !== null);
  const [worstSource, listedUsd] = listedValues.length
    ? listedValues.reduce((worst, entry) => (Math.abs(entry[1] - 1) > Math.abs(worst[1] - 1) ? entry : worst))
    : [null, null];
  const smallest = exits.find(({ rate }) => rate !== null);
  const sourceName = { jupiter: 'Jupiter', coingecko: 'CoinGecko' };

  const signals = [pegSignal('peg_price', listedUsd === null ? null : bps(listedUsd, 1),
    listedUsd === null ? 'No listed price was available.'
      : `${sourceName[worstSource]} lists ${round(listedUsd, 6)} USD (${bps(listedUsd, 1)} bps from 1 USD)${listedValues.length > 1 ? ', the furthest from the peg of the listed prices' : ''}.`,
    ['jupiter-price', 'coingecko-price'], { core: true })];
  for (const exit of exits) {
    const id = `exit_${exit.sizeUsd}`;
    if (exit.quote.coverage.status === 'unavailable') {
      signals.push(signal({ id, severity: 'critical', title: `Jupiter found no route to sell ${exit.sizeUsd} USD of this stablecoin.`, value: exit.sizeUsd, sources: [exit.quote.coverage.id] }));
    } else if (exit.deviationBps === null) {
      signals.push(signal({ id, severity: 'unknown', title: `The exit rate for ${exit.sizeUsd} USD could not be measured.`, sources: [exit.quote.coverage.id] }));
    } else {
      const { warning, critical } = PEG_HEALTH_THRESHOLDS.exitDiscountBps;
      const discount = -exit.deviationBps;
      signals.push(signal({
        id, severity: discount >= critical ? 'critical' : discount >= warning ? 'warning' : 'ok',
        title: `Selling ${exit.sizeUsd} USD returns ${round(exit.rate, 6)} USD per token (${exit.deviationBps} bps), via ${counterSymbol}.`,
        value: exit.deviationBps, threshold: { warning: -warning, critical: -critical }, sources: [exit.quote.coverage.id, 'jupiter-price'],
      }));
    }
  }
  const sourceCheck = compareNumbers('priceUsd', { ...listed, executable: smallest ? round(smallest.rate, 8) : null }, {
    tolerancePct: PEG_HEALTH_THRESHOLDS.sourceSpreadPct, note: `Listed prices versus the rate from the smallest Jupiter exit quote into ${counterSymbol}.`,
  });
  if (sourceCheck.agree === false) {
    signals.push(signal({ id: 'sources_disagree', severity: 'warning', title: `Price sources differ by ${sourceCheck.spreadPct}%. One of them may be stale or the peg may be moving.`, value: sourceCheck.spreadPct, threshold: { warning: PEG_HEALTH_THRESHOLDS.sourceSpreadPct }, sources: ['jupiter-price', 'coingecko-price'] }));
  }
  if (counterPrice?.priced && Math.abs(bps(counterPrice.usdPrice, 1)) >= PEG_HEALTH_THRESHOLDS.pegDeviationBps.warning) {
    signals.push(signal({ id: 'counter_off_peg', severity: 'warning', title: `${counterSymbol}, the comparison stablecoin, is itself at ${counterPrice.usdPrice} USD.`, value: counterPrice.usdPrice, sources: ['jupiter-price'] }));
  }
  const liquidity = tokenPrice?.liquidityUsd ?? null;
  if (liquidity !== null) {
    const { critical, warning } = PEG_HEALTH_THRESHOLDS.liquidityUsd;
    signals.push(signal({ id: 'liquidity', severity: liquidity < critical ? 'critical' : liquidity < warning ? 'warning' : 'ok', title: `Jupiter reports ${Math.round(liquidity)} USD of liquidity.`, value: round(liquidity), threshold: { critical, warning }, sources: ['jupiter-price'] }));
  }
  signals.push(...issuerSignals(mint.data));

  const coverage = [jupiter, coingecko, mint, ...exits.map(({ quote }) => quote)].map(({ coverage: item }) => item);
  const anyRate = listedUsd !== null || exits.some(({ rate }) => rate !== null);
  const status = !anyRate ? 'failed' : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  return {
    status,
    subject: { network: 'solana', tokenAddress, peg: 'USD', sizesUsd, exitCurrency: counterSymbol },
    summary: {
      listedPricesUsd: listed,
      worstListedPriceUsd: listedUsd === null ? null : round(listedUsd, 8),
      worstListedDeviationBps: listedUsd === null ? null : bps(listedUsd, 1),
      exits: exits.map(({ sizeUsd, rate, deviationBps, priceImpactPct }) => ({ sizeUsd, rateUsd: rate === null ? null : round(rate, 8), deviationBps, priceImpactPct })),
      liquidityUsd: liquidity === null ? null : round(liquidity),
      supply: mint.data ? { raw: mint.data.supplyRaw, decimals: mint.data.decimals, tokens: fromRaw(mint.data.supplyRaw, mint.data.decimals) } : null,
      issuer: mint.data ? { mintAuthority: mint.data.mintAuthority, freezeAuthority: mint.data.freezeAuthority, program: mint.data.program, extensions: (mint.data.extensions ?? []).map(({ type }) => type) } : null,
    },
    signals,
    checks: [sourceCheck],
    coverage,
    caveats: [
      'Peg is measured against 1 USD. Exit rates are Jupiter ExactIn quotes into another stablecoin, converted with Jupiter’s price for it.',
      'A quote is an indication. Large exits can execute worse than quoted when liquidity moves.',
      'This checks market price and exit liquidity, not reserves or redemption with the issuer.',
    ],
    details: { jupiter: jupiter.data ? Object.fromEntries(jupiter.data) : null, coingecko: coingecko.data, mint: mint.data, quotes: exits.map(({ sizeUsd, quote }) => ({ sizeUsd, quote: quote.data })) },
  };
}

export const PEG_HEALTH = {
  id: PEG_HEALTH_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Stablecoin Peg Health',
  description: 'Is a Solana stablecoin holding its 1 USD peg, and can you exit at size? Compares Jupiter’s and CoinGecko’s listed prices with live Jupiter exit quotes at up to three sizes, and reads the issuer’s on-chain controls.',
  tags: ['playbook', 'solana', 'stablecoin', 'peg', 'depeg', 'usdc', 'usdt', 'pyusd', 'usdg', 'exit', 'liquidity', 'is this stablecoin safe'],
  provider: 'cryptonode',
  sourceProviders: ['jupiter', 'coingecko', 'solana'],
  requiredSourceProviders: ['jupiter'],
  sourceSelection: true,
  maxProviderCalls: 3 + SIZES.maxCount,
  endpoint: 'POST /v1/runs',
  required: ['tokenAddress'],
  input: {
    tokenAddress: 'string (Solana mint of a USD stablecoin)',
    sizesUsd: `array of 1–${SIZES.maxCount} exit sizes in USD, ${SIZES.min}–${SIZES.max} each (optional, default ${SIZES.default.join(' and ')})`,
    format: 'compact (default) or full',
  },
  examples: [{ tokenAddress: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo' }],
  inputSchema: {
    type: 'object',
    properties: {
      tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      sizesUsd: { type: 'array', items: { type: 'number', minimum: SIZES.min, maximum: SIZES.max }, minItems: 1, maxItems: SIZES.maxCount, uniqueItems: true, default: SIZES.default },
      format: FORMAT_SCHEMA,
    },
    required: ['tokenAddress'], additionalProperties: false,
  },
  composes: ['jup.price', 'cg.onchain.token_price', 'solana.rpc.mint', 'cn.solana.jupiter_quote_check'],
  providerRequirements: () => ({ mode: 'all', providers: ['jupiter'] }),
  estimateProviderCalls: (input = {}) => 3 + (Array.isArray(input.sizesUsd) ? input.sizesUsd.length : SIZES.default.length),
  prepare(input) {
    ensureKeys(input, ['tokenAddress', 'sizesUsd', 'format']);
    const tokenAddress = validateTokenAddress(input.tokenAddress, 'solana');
    const sizesUsd = input.sizesUsd ?? SIZES.default;
    if (!Array.isArray(sizesUsd) || sizesUsd.length < 1 || sizesUsd.length > SIZES.maxCount
      || sizesUsd.some((size) => typeof size !== 'number' || !Number.isFinite(size) || size < SIZES.min || size > SIZES.max)
      || new Set(sizesUsd).size !== sizesUsd.length) {
      throw invalid(`sizesUsd must list 1–${SIZES.maxCount} different numbers from ${SIZES.min} to ${SIZES.max}.`);
    }
    const format = readFormat(input.format);
    const sorted = [...sizesUsd].sort((a, b) => a - b);
    return async (client) => playbookResult(PEG_HEALTH, { ...(await assessPegHealth({ tokenAddress, sizesUsd: sorted }, client)), format });
  },
};
