// NodeX run card. src/mcp-apps.mjs bundles this module and its dependencies into the
// self-contained MCP Apps resource. The host supplies results through postMessage.
// Node imports this module in tests for cardModel; the browser code at the bottom needs a window.

import { mountOutlookChart, outlookCandleTime, outlookChartPrices, outlookUsd } from './mcp-app-chart.mjs';
import { compactDecimal, exactUsd, fullDecimal } from './mcp-app-numbers.mjs';
import { OUTLOOK_TIMEFRAMES } from './playbooks/market-outlook-timeframes.mjs';

export const TOKEN_SAFETY_ID = 'pb.solana.token_safety';
export const UI_PROTOCOL_VERSION = '2026-01-26';

const PROVIDERS = { solana: 'Solana', coingecko: 'CoinGecko', jupiter: 'Jupiter', raydium: 'Raydium', cryptonode: 'NodeX' };
const RISK = {
  low: { label: 'Low risk', tone: 'ok' },
  elevated: { label: 'Elevated risk', tone: 'warn' },
  high: { label: 'High risk', tone: 'bad' },
  unknown: { label: 'Risk unknown', tone: 'muted' },
};
const COVERAGE = {
  partial: 'Some information was unavailable. Treat this as a partial result.',
  no_data: 'There was no data for this check.',
  failed: 'The check could not finish. Try running it again.',
};
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 });

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

export function formatUsd(micros) {
  return finite(micros) === null ? null : money.format(micros / 1_000_000);
}

function shortAddress(address) {
  const value = text(address);
  return value && value.length > 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
}

function capitalize(value) {
  const word = text(value)?.replaceAll('_', ' ');
  return word ? word[0].toUpperCase() + word.slice(1) : null;
}

// The tool result as the host hands it over: structuredContent, or the same JSON in the text block.
export function readPayload(result) {
  if (!isObject(result)) return null;
  if (isObject(result.structuredContent)) return result.structuredContent;
  const block = Array.isArray(result.content) ? result.content.find((item) => item?.type === 'text') : null;
  try {
    const parsed = JSON.parse(block?.text ?? '');
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function priceLabel(run) {
  if (!run) return null;
  if (run.mode === 'test') return 'Test run · free';
  const charged = finite(run.billing?.chargedMicros);
  if (charged === null) return null;
  return charged > 0 ? formatUsd(charged) : 'Not charged';
}

function receiptLabel(run) {
  if (!run) return 'No receipt';
  const attestation = run.attestation;
  const signatureAttached = isObject(attestation) && text(attestation.signature) && text(run.id) && attestation.payload?.runId === run.id;
  return signatureAttached ? 'Signature attached' : 'No signed receipt';
}

// Providers that answered: Playbook coverage, else the run's provider attempts, else the result's own meta.
function answeredSources(data, run, outcome) {
  const seen = [];
  const add = (provider) => {
    const name = text(provider);
    const label = name && (PROVIDERS[name] ?? capitalize(name));
    if (label && !seen.includes(label)) seen.push(label);
  };
  if (Array.isArray(data?.coverage)) {
    for (const item of data.coverage) if (item?.status === 'success') add(item.provider);
    return seen;
  }
  if (Array.isArray(run?.usage?.attempts)) {
    for (const attempt of run.usage.attempts) if (attempt?.status === 'success') add(attempt.provider);
  }
  if (!seen.length && data && outcome?.meta?.provider !== 'cryptonode') add(outcome?.meta?.provider);
  return seen;
}

function authority(data, kind) {
  const reported = data.summary?.authorities?.[kind];
  const state = reported === 'active' || reported === 'revoked' ? reported
    : { ok: 'revoked', critical: 'active' }[data.signals?.find?.((item) => item?.id === `${kind}_authority`)?.severity] ?? null;
  if (state === 'active') return { value: 'Active', tone: 'bad' };
  if (state === 'revoked') return { value: 'Revoked' };
  return { value: 'Unknown', tone: 'muted' };
}

function tokenLabel(data) {
  const token = data.summary?.token;
  const symbol = text(token?.symbol) ?? text(token?.name);
  const address = shortAddress(data.subject?.tokenAddress);
  return [symbol, address].filter(Boolean).join(' · ') || null;
}

function grade(data) {
  if (!data?.playbook) return null;
  if (data.status === 'failed') return { label: 'Check failed', tone: 'bad' };
  if (data.status === 'no_data') return { label: 'No data', tone: 'muted' };
  return riskCell(data.riskLevel);
}

function tokenSafetyView(data) {
  const mint = authority(data, 'mint');
  const freeze = authority(data, 'freeze');
  const holders = percent(data.summary?.holders?.top10Pct);
  const spot = data.summary?.market?.priceUsd;
  const headline = mint.value === 'Active' && freeze.value === 'Active'
    ? 'Someone can still create more tokens and freeze accounts.'
    : mint.value === 'Active' ? 'Someone can still create more of this token.'
    : freeze.value === 'Active' ? 'Someone can still freeze token accounts.'
    : mint.value === 'Revoked' && freeze.value === 'Revoked' ? 'The permissions to create tokens and freeze accounts were removed.'
    : 'One or more token permissions could not be confirmed.';
  return {
    presentation: 'token-safety',
    caption: tokenLabel(data),
    headline,
    metrics: [
      { label: 'Mint authority', ...mint },
      { label: 'Freeze authority', ...freeze },
      { label: 'Top 10 holders', value: holders ?? 'Unavailable' },
      { label: 'Token price', value: usd(spot) ?? 'Unavailable', exact: exactUsd(spot) },
    ],
    sections: [],
  };
}

const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 6 });
const wholeNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const priceUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 });
const smallUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 4 });
const amountUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const briefUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumSignificantDigits: 3 });
const twoDecimals = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const tinyNumber = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });
// Token prices keep four significant digits below $1, with a subscript for runs of leading zeros.
export function usd(value, precise = true) {
  const amount = text(value) === null ? value : Number(value);
  if (finite(amount) === null) return null;
  if (!precise) return amountUsd.format(amount || 0);
  return Math.abs(amount) < 1 && amount !== 0 ? compactDecimal(smallUsd.format(amount)) : priceUsd.format(amount || 0);
}
const units = (value, suffix = '') => finite(value) === null ? null : `${compactDecimal((Math.abs(value) < 0.001 ? tinyNumber : decimal).format(value || 0))}${suffix}`;
export const percent = (value) => finite(value) === null ? null : `${compactDecimal((Math.abs(value) < 0.01 ? tinyNumber : twoDecimals).format(value || 0))}%`;
const fromBps = (value) => finite(value) === null ? null : percent(value / 100);
const moneyAmount = (value) => usd(value, false);
const bool = (value, yes, no) => value === true ? yes : value === false ? no : null;
const items = (value) => Array.isArray(value) ? value.filter(isObject) : [];
const names = (value) => Array.isArray(value) ? value.filter(text).join(' · ') || null : null;
const metrics = (...pairs) => pairs.map(([label, value]) => ({ label, value: value ?? 'Unavailable' }));
const table = (title, columns, entries, detail = false) => ({ title, columns, entries, detail });
const lines = (title, entries, detail = false) => ({ title, lines: entries.filter(text), detail });
const bar = (label, value, amount, tone) => ({ label, value, amount, tone });
const bars = (title, entries, scale) => ({ title, scale, bars: entries.filter(({ amount }) => finite(amount) !== null && amount >= 0) });
const riskCell = (risk) => Object.hasOwn(RISK, risk) ? RISK[risk] : RISK.unknown;
const readableAsset = (mint) => ({
  So11111111111111111111111111111111111111112: 'SOL',
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 'BONK',
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: 'JUP',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
}[mint] ?? shortAddress(mint));

function outlookChart(summary, details, priceOnly) {
  const timeframe = summary.chart?.timeframe ?? '4h';
  if (!Object.hasOwn(OUTLOOK_TIMEFRAMES, timeframe) || (!summary.chart && !summary.fourHour)) return null;
  const { ms } = OUTLOOK_TIMEFRAMES[timeframe];
  // Older full receipts already contain these candles. Compact receipts from before the chart
  // still render their original statistics and trading play.
  const history = summary.chart?.candles ?? details?.candles?.fourHour;
  const candles = items(history).map((row) => ({ ...row, start: Date.parse(row.startAt) }))
    .sort((left, right) => left.start - right.start);
  if (!candles.every((candle, index) => (
    Number.isFinite(candle.start) && candle.start % ms === 0
    && (index === 0 || candle.start > candles[index - 1].start)
    && [candle.open, candle.high, candle.low, candle.close].every((value) => finite(value) !== null && value > 0)
    && candle.low <= Math.min(candle.open, candle.close) && candle.high >= Math.max(candle.open, candle.close)
  ))) return null;

  // Use the latest 24 closed intervals at the snapshot, including gaps at either edge.
  const asOf = Date.parse(summary.asOf);
  const boundary = Number.isFinite(asOf) ? Math.floor(asOf / ms) * ms : candles.at(-1)?.start + ms;
  const start = boundary - 24 * ms;
  const observed = candles.filter((candle) => candle.start >= start && candle.start < boundary);
  if (observed.length < 2) return null;
  const byStart = new Map(observed.map(({ start, open, high, low, close }) => [start, { open, high, low, close }]));
  const plotted = Array.from({ length: 24 }, (_, index) => {
    const at = start + index * ms;
    return { time: at / 1_000, ...byStart.get(at) };
  });
  const play = summary.tradePlay;
  const range = summary.selectedWindow ?? summary.fourHour;
  const { supportUsd, resistanceUsd } = range ?? {};
  const candidates = observed.length < plotted.length || !range?.trend ? [] : play?.status === 'watch'
    ? [['Target', play.targetUsd, 'target'], ['Trigger', play.confirmation?.closeAboveUsd, 'trigger'], ['Invalidation', play.invalidationUsd, 'invalidation']]
    : supportUsd === resistanceUsd
      ? [['Support and resistance', supportUsd, 'support']]
      : [['Resistance', resistanceUsd, 'resistance'], ['Support', supportUsd, 'support']];
  return {
    title: `${capitalize(OUTLOOK_TIMEFRAMES[timeframe].modifier)} price chart`,
    chart: {
      timeframe, candles: plotted, observedCount: observed.length,
      source: text(summary.pool?.name) ?? (priceOnly ? 'Aggregate USD market' : 'Solana pool'),
      levels: candidates.filter(([, price]) => finite(price) !== null && price > 0)
        .map(([label, price, kind]) => ({ label, price, value: outlookUsd(price), kind })),
    },
  };
}

function outlookView({ subject, summary, details }) {
  const { tradePlay: play, market, fourHour, daily } = summary;
  const timeframe = Object.hasOwn(OUTLOOK_TIMEFRAMES, summary.timeframe) ? summary.timeframe : '4h';
  const { label, modifier } = OUTLOOK_TIMEFRAMES[timeframe];
  const trends = timeframe === '1d' ? [['Daily', daily]] : [[label, summary.selectedWindow ?? fourHour], ['Daily', daily]];
  const confirmation = `${capitalize(modifier)} close above`;
  const watch = play?.status === 'watch';
  const bitcoin = subject.network === 'bitcoin';
  const aggregated = subject.market === 'aggregated';
  const priceOnly = bitcoin || aggregated;
  const scenarioLabels = { upside: 'Upside break', range: 'Range holds', downside: 'Downside break' };
  const asset = text(summary.token?.symbol)?.toUpperCase() ?? readableAsset(subject.tokenAddress) ?? text(subject.coinId);
  const expiry = text(play?.expiresAt);
  const chart = outlookChart(summary, details, priceOnly);
  const reasons = items(play?.reasons);
  const [reason, ...otherReasons] = reasons.map((item) => text(item.text)).filter(Boolean);
  const missingChart = text(summary.asOf) && reasons.some(({ id }) => id === 'missing_history');
  return {
    presentation: 'market-outlook',
    caption: [asset, label].filter(Boolean).join(' · '),
    decision: watch ? { label: 'Watch for a break', tone: 'ok' } : { label: 'Stand aside', tone: 'muted' },
    headline: watch ? (`${timeframe === '1d' ? 'The daily trend is rising.' : 'Both trends are rising.'} This setup needs a ${modifier} close above the trigger${priceOnly ? '.' : ' with higher trading volume.'}`)
      : reason ?? 'Stand aside until conditions improve.',
    metrics: [
      { label: 'Spot price', value: outlookUsd(market?.spotUsd) ?? 'Unavailable', exact: exactUsd(market?.spotUsd) },
      ...metrics(['Market trend', summary.bias === 'unknown' ? null : capitalize(summary.bias)]),
      { label: '24-hour volume', value: finite(market?.volume24hUsd) === null ? 'Unavailable' : briefUsd.format(market.volume24hUsd), exact: moneyAmount(market?.volume24hUsd) },
    ],
    sections: [
      chart ?? (missingChart ? lines('Price chart', ['CoinGecko returned too few recent closed candles to draw this chart.']) : null),
      watch ? table('Trading play', ['Check', 'Level or condition'], [
        ['Confirmation', `${confirmation} ${outlookUsd(play.confirmation.closeAboveUsd)}`],
        priceOnly ? ['Volume on that close', 'Per-candle market volume unavailable']
          : ['Volume on that close', `At least ${units(play.confirmation.minVolumeRatio, '×')} the prior 20-candle average`],
        ['Setup invalid below', outlookUsd(play.invalidationUsd)],
        ['Projected target', outlookUsd(play.targetUsd)],
        ['Reward per $1 at risk', finite(play.grossRewardToRisk) === null ? null : `${moneyAmount(play.grossRewardToRisk)} at the trigger, before costs`],
        ['Valid until', expiry ? expiry.replace('T', ' ').slice(0, 16) + ' UTC' : null],
      ], true) : lines('Other reasons to stand aside', otherReasons, true),
      table('What to watch', ['Scenario', 'Price area', 'What it means'], items(summary.scenarios).map((row) => [
        scenarioLabels[row.id] ?? capitalize(row.id),
        row.id === 'range' ? `${outlookUsd(row.lowerUsd)} – ${outlookUsd(row.upperUsd)}` : `${row.id === 'upside' ? 'Above' : 'Below'} ${outlookUsd(row.levelUsd)}`,
        text(row.read),
      ]), true),
      table('Trend details', ['Window', 'Trend', 'Momentum (RSI)', 'Typical move', ...(!priceOnly ? ['Relative volume'] : [])], trends
        .map(([label, row]) => [label, capitalize(row?.trend), units(row?.rsi14), percent(row?.atr14Pct), ...(!priceOnly ? [units(row?.relativeVolumeRatio, '×')] : [])]), true),
      table(aggregated ? 'Price checks' : 'Price and liquidity checks', ['Check', 'Result'], aggregated ? [
        ['CoinGecko spot price', outlookUsd(market?.spotUsd)],
        ...items(market?.venues).map(({ name, priceUsd }) => [name, outlookUsd(priceUsd)]),
        ['Difference between exchange prices', percent(market?.sourceSpreadPct)],
      ] : bitcoin ? [
        ['CoinGecko native BTC price', market?.coingeckoFresh ? outlookUsd(market.coingeckoUsd) : null],
        ['Jupiter cbBTC reference', market?.jupiterFresh ? outlookUsd(market.jupiterUsd) : null],
        ['Price difference', percent(market?.sourceSpreadPct)],
        ['cbBTC reference liquidity', moneyAmount(market?.proxyLiquidityUsd)],
      ] : [
        ['Pool used for the charts', text(summary.pool?.name) ?? shortAddress(summary.pool?.address)],
        ['CoinGecko price', market?.coingeckoFresh ? outlookUsd(market.coingeckoUsd) : null],
        ['CoinGecko 1-minute close', outlookUsd(market?.coingeckoMinuteCloseUsd)],
        ['Jupiter price', market?.jupiterFresh ? outlookUsd(market.jupiterUsd) : null],
        ['Price difference', percent(market?.sourceSpreadPct)],
        ['Reported liquidity', moneyAmount(market?.liquidityUsd)],
      ], true),
    ],
  };
}

const PLAYBOOK_CARDS = {
  [TOKEN_SAFETY_ID]: tokenSafetyView,
  'pb.solana.market_outlook': outlookView,
  'pb.solana.pre_trade_check': ({ subject: s, summary: { trade, valuation: v, outputToken: t } }) => ({
    caption: [readableAsset(s.inputMint), text(t?.token?.symbol) ?? readableAsset(s.outputMint)].filter(Boolean).join(' to '),
    headline: trade?.outAmount ? 'A swap quote is available. The value you receive can change before the trade goes through.' : 'A usable swap quote was unavailable.',
    metrics: metrics(['What you send', moneyAmount(v?.inputValueUsd)], ['What you receive (quoted)', moneyAmount(v?.outputValueUsd)], ['Estimated value difference', fromBps(v?.gapBps)]),
    sections: [
      table('Route', ['Venue', 'Allocation'], items(trade?.route).map((step) => [text(step.label), percent(step.percent)])),
      table('Token and quote details', ['Check', 'Result'], [
        ['Maximum price movement', fromBps(trade?.slippageBps)],
        ['Risk level', riskCell(t?.riskLevel)],
        ['Top 10 holders', percent(t?.holders?.top10Pct)],
        ['Liquidity', moneyAmount(t?.liquidity?.totalUsd)],
      ], true),
    ],
  }),
  'pb.solana.launch_triage': ({ summary: s }) => ({
    headline: items(s.shortlist).length ? `${items(s.shortlist).filter(pool => pool.riskLevel === 'low').length} of ${items(s.shortlist).length} shortlisted pools passed the first screen. Check each token separately.` : null,
    metrics: metrics(['Pools checked', units(s.scannedPoolCount)], ['Pools shortlisted', units(items(s.shortlist).length)]),
    sections: [
      table('Shortlisted pools', ['Pool', 'Risk', 'Funds in pool'], items(s.shortlist).map((pool) => [
        text(pool.name) ?? shortAddress(pool.poolAddress), riskCell(pool.riskLevel), moneyAmount(pool.liquidityUsd),
      ])),
      table('Trading volume', ['Pool', 'Past 24 hours'], items(s.shortlist).map((pool) => [
        text(pool.name) ?? shortAddress(pool.poolAddress), moneyAmount(pool.volume24hUsd),
      ]), true),
    ],
    empty: 'No pools matched this screen.',
  }),
  'pb.solana.price_sanity': ({ subject: s, summary: d }) => ({
    caption: readableAsset(s.tokenAddress),
    headline: finite(d.spreadPct) === null ? 'There were too few prices to measure how closely sources agree.' : 'Listed prices and trade quotes can differ. This check compares both.',
    metrics: metrics(['Price difference across sources', percent(d.spreadPct)], ['Buy and sell price gap', fromBps(d.roundTripBps)], ['Available liquidity', moneyAmount(d.liquidityUsd)]),
    sections: [table('Price comparison', ['Source', 'Per token'], [
      ['Jupiter', usd(d.prices?.jupiter)], ['CoinGecko', usd(d.prices?.coingecko)],
      ['Midpoint of buy and sell quotes', usd(d.prices?.executableMid)], ['Buy quote', usd(d.prices?.buyUsd)], ['Sell quote', usd(d.prices?.sellUsd)],
    ])],
  }),
  'pb.solana.peg_health': ({ subject: s, summary: d }) => ({
    caption: readableAsset(s.tokenAddress),
    headline: finite(d.worstListedPriceUsd) === null ? 'There was no listed price to compare with the $1 target.' : 'This compares the listed price with the $1 target and shows what different sale sizes quote.',
    metrics: metrics(['Listed price furthest from $1', usd(d.worstListedPriceUsd)], ['Difference from $1', fromBps(d.worstListedDeviationBps)], ['Available liquidity', moneyAmount(d.liquidityUsd)]),
    sections: [table(s.exitCurrency ? `Selling into ${s.exitCurrency}` : 'Sell quotes', ['Sale size', 'Per token', 'From $1'], items(d.exits).map((exit) => [
      moneyAmount(exit.sizeUsd), usd(exit.rateUsd), fromBps(exit.deviationBps),
    ]))],
  }),
  'pb.solana.yield_check': ({ summary: { market: m, kamino } }) => ({
    caption: text(m?.asset),
    headline: m ? 'The annual rate is an estimate. The withdrawal limit shows what can come out now.' : null,
    metrics: m ? metrics(['Estimated annual return', percent(m.totalApyPct)], ['Base rate', percent(m.supplyApyPct)], ['Added by rewards', percent(m.rewardsApyPct)]) : [],
    sections: [
      bars('Withdrawals', [bar('Deposits withdrawable now', percent(m?.withdrawablePct), m?.withdrawablePct)], 100),
      table('Liquidity', ['Metric', 'Amount'], [
        ['Current deposits', units(m?.totalAssets, m?.asset ? ` ${m.asset}` : '')],
        ['Available now', units(m?.withdrawable, m?.asset ? ` ${m.asset}` : '')],
        ['Kamino comparison', units(kamino?.availableNow, m?.asset ? ` ${m.asset}` : '')],
      ], true),
    ],
    empty: 'No lending market data was available for this asset.',
  }),
  'pb.solana.pool_move_explain': ({ subject: s, summary: d }) => ({
    caption: text(d.pool?.name) ?? shortAddress(s.poolAddress),
    headline: finite(d.price?.changePct) === null ? 'There was no complete price window to compare.' : 'Buy and sell activity shows what happened during the window.',
    metrics: metrics(['Price change', percent(d.price?.changePct)], ['Price at end', usd(d.price?.endUsd)], ['Funds in the pool', moneyAmount(d.pool?.reserveUsd)]),
    sections: [
      bars('Observed trade flow', [
        bar('Buys', moneyAmount(d.trades?.buyUsd), d.trades?.buyUsd, 'ok'),
        bar('Sells', moneyAmount(d.trades?.sellUsd), d.trades?.sellUsd, 'warn'),
      ]),
      table('Liquidity movements', ['Metric', 'Amount'], [
        ['Added', moneyAmount(d.liquidity?.addedUsd)], ['Removed', moneyAmount(d.liquidity?.removedUsd)],
      ], true),
    ],
    empty: 'No pool activity was available for this window.',
  }),
  'pb.solana.transfer_preflight': ({ subject: s, summary: d, signals }) => ({
    caption: shortAddress(d.recipient?.address ?? s.recipient),
    headline: text(items(signals).find(({ id }) => id === 'recipient')?.title) ?? 'The recipient address could not be confirmed.',
    metrics: metrics(['Amount to send', units(s.amount, ` ${d.token?.symbol ?? readableAsset(s.asset) ?? 'tokens'}`)], ['Estimated value', moneyAmount(d.valueUsd)]),
    sections: [
      table('Destination checks', ['Check', 'Result'], [
        ['Recipient', bool(d.recipient?.exists, 'Existing account', 'New address')],
        ['Can be a regular wallet', bool(d.recipient?.canHavePrivateKey, 'Yes', 'No')],
        ['Token account', bool(d.token?.recipientTokenAccountExists, 'Exists', 'Needs creation')],
      ]),
    ],
  }),
  'pb.solana.tx_preflight': ({ summary: d }) => ({
    headline: d.simulation?.ok === true ? 'The transaction passed simulation. Its expected balance changes are below.'
      : d.simulation?.ok === false ? 'The transaction failed in simulation.' : 'A simulation result was unavailable.',
    metrics: metrics(['Simulation', bool(d.simulation?.ok, 'Passed', 'Failed')], ['Priority fee', units(d.fees?.priorityFeeSol, ' SOL')]),
    sections: [
      table('Balance changes', ['Asset', 'Change', 'USD value'], items(d.balanceChanges).map((change) => [
        readableAsset(change.mint), units(change.deltaSol ?? change.delta) ?? text(change.deltaRaw), moneyAmount(change.valueUsd),
      ])),
      table('Instructions', ['Program', 'Instruction'], items(d.instructions).map(({ program, kind }) => [text(program), capitalize(kind)]), true),
      lines('Simulation log', Array.isArray(d.simulation?.logsTail) && d.simulation?.ok === false ? d.simulation.logsTail : [], true),
    ],
  }),
  'pb.solana.exit_check': ({ subject: s, summary: d }) => ({
    caption: [readableAsset(s.tokenAddress), text(s.exitTo)].filter(Boolean).join(' to '),
    headline: finite(d.exit?.receivedUsd) === null ? 'There was no usable quote to sell this amount.' : 'This is what the position was quoted to sell for at the requested size.',
    metrics: metrics(['Estimated position value', moneyAmount(d.position?.notionalUsd)], ['What you would receive', moneyAmount(d.exit?.receivedUsd)], ['Estimated cost to sell', fromBps(d.exit?.costBps)]),
    sections: [table('Exit execution', ['Metric', 'Value'], [
      ['Listed price', usd(d.listedPriceUsd)], ['Quoted exit price', usd(d.exit?.rateUsd)],
      ['Liquidity', moneyAmount(d.liquidityUsd)], ['Route', names(d.exit?.route)],
      ['Price difference for this size', fromBps(d.exit?.sizeSlippageBps)],
    ], true)],
  }),
  'pb.solana.wallet_health': ({ subject: s, summary: d }) => ({
    caption: shortAddress(s.walletAddress),
    headline: d.exists === false ? 'There is no active SOL account at this address.'
      : !items(d.holdings).length ? 'No token holdings with a price were found.'
      : 'The estimated total includes balances with an available price.',
    metrics: metrics(['Estimated wallet value', moneyAmount(d.pricedValueUsd)], ['SOL balance', units(d.solBalance, ' SOL')], ['Token spending approvals', units(d.tokenAccounts?.withApprovals)]),
    sections: [
      bars('Tokens with a price', items(d.holdings).map((holding) => bar(readableAsset(holding.mint), moneyAmount(holding.valueUsd), holding.valueUsd))),
      table('Pricing details', ['Metric', 'Count'], [['Holdings without a price', units(d.unpricedCount)]], true),
    ],
    empty: 'No priced token holdings were returned.',
  }),
  'pb.solana.lst_health': ({ subject: s, summary: d }) => ({
    caption: text(d.symbol) ?? readableAsset(s.tokenAddress),
    headline: d.stakePool ? 'This compares the SOL backing of each token with its market and sell prices.' : 'The underlying stake pool could not be read.',
    metrics: metrics(
      ['SOL in the pool', finite(d.stakePool?.totalStakedSol) === null ? null : `${wholeNumber.format(d.stakePool.totalStakedSol)} SOL`],
      ['Fee on staking rewards', percent(d.stakePool?.epochFeePct)],
    ),
    sections: [table('Value per staking token', ['Reference', 'SOL'], [
      ['SOL backing', units(d.stakePool?.solPerToken)], ['Market rate', units(d.market?.solPerToken)], ['Sell quote', units(d.exit?.solPerToken)],
    ])],
  }),
  'pb.solana.token_safety_batch': ({ summary: d }) => ({
    headline: items(d.tokens).length ? 'Compare the risk flags and ownership concentration of the tokens in this batch.' : null,
    metrics: metrics(['Tokens checked', units(items(d.tokens).length)], ['High risk', units(d.riskCounts?.high)], ['Risk unknown', units(d.riskCounts?.unknown)]),
    sections: [
      table('Token comparison', ['Token', 'Risk', '10 largest holders'], items(d.tokens).map((token) => [
        text(token.symbol) ?? readableAsset(token.tokenAddress), riskCell(token.riskLevel), percent(token.top10HolderPct),
      ])),
      table('Trading liquidity', ['Token', 'Available liquidity'], items(d.tokens).map((token) => [
        text(token.symbol) ?? readableAsset(token.tokenAddress), moneyAmount(token.liquidityUsd),
      ]), true),
    ],
    empty: 'No token results were returned.',
  }),
  'pb.solana.guard': ({ guard }, decision, approval) => ({
    caption: [capitalize(guard?.action), text(guard?.delegate?.name)].filter(Boolean).join(' · '),
    decision: Object.hasOwn(GUARD_GRADES, decision?.verdict) ? GUARD_GRADES[decision.verdict] : { label: 'No verdict', tone: 'muted' },
    headline: {
      allow: 'No Guard rule blocked the proposed action.',
      review: 'This action needs review before you proceed.',
      deny: 'Guard blocked this action.',
    }[decision?.verdict] ?? null,
    metrics: approval ? metrics(['Approval status', capitalize(approval.status)]) : [],
    sections: [lines('Decision reasons', Array.isArray(decision?.reasons) ? decision.reasons : [])],
    empty: 'No decision was returned for this action.',
  }),
};

const GUARD_GRADES = { allow: { label: 'Allow', tone: 'ok' }, review: { label: 'Review required', tone: 'warn' }, deny: { label: 'Deny', tone: 'bad' } };

const CHECK_LABELS = {
  mintAuthority: 'Mint authority', freezeAuthority: 'Freeze authority', liquidityUsd: 'Liquidity', top10HolderPct: 'Top 10 holders',
  tradeValueUsd: 'Trade value', priceUsd: 'Price', spotPriceUsd: 'Spot price', baseTokenPriceUsd: 'Token price', assetPriceUsd: 'Asset price',
  exchangeSpotPriceUsd: 'Exchange prices', marketSpotVsExchangesUsd: 'Market and exchange prices', btcUsdVsCbBtcProxyUsd: 'BTC price',
  jlTokenSupplyRaw: 'Deposit token supply', jlTokenDecimals: 'Deposit token decimals', sampledTransactions: 'Trade sample',
  recipientIsWallet: 'Recipient is a wallet', decimals: 'Token decimals', solPerToken: 'SOL per token', tokenSupply: 'Token supply',
  sentSol: 'SOL sent', sentTokens: 'Tokens sent',
};
const CHECKS_SHOWN = 4;

function checkLabel(field) {
  if (Object.hasOwn(CHECK_LABELS, field)) return CHECK_LABELS[field];
  return capitalize(String(field).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase());
}

// One row per checked field: do the sources agree? Disagreements first.
export function crossChecks(checks) {
  const groups = new Map();
  for (const item of items(checks)) {
    if (!text(item.field)) continue;
    if (!groups.has(item.field)) groups.set(item.field, []);
    groups.get(item.field).push(item);
  }
  const rows = [];
  for (const [field, group] of groups) {
    const decided = group.filter(({ agree }) => typeof agree === 'boolean');
    const differ = decided.filter(({ agree }) => agree === false);
    const answered = (item) => (isObject(item?.values) ? Object.values(item.values).filter((value) => value !== null && value !== undefined).length : 0);
    let value;
    let tone;
    if (!decided.length) {
      value = 'One source only';
      tone = 'muted';
    } else if (differ.length) {
      const spread = decided.length === 1 ? percent(differ[0].spreadPct) : null;
      value = decided.length > 1 ? `Sources differ in ${differ.length} of ${decided.length} checks` : spread ? `Sources differ by ${spread}` : 'Sources differ';
      tone = 'warn';
    } else {
      value = decided.length > 1 ? `Sources agree in ${decided.length} of ${decided.length} checks` : `${answered(decided[0])} sources agree`;
      tone = 'ok';
    }
    rows.push({ label: checkLabel(field), value, tone });
  }
  const order = { warn: 0, ok: 1, muted: 2 };
  return rows.sort((a, b) => order[a.tone] - order[b.tone]);
}

const NEXT_STEPS = {
  [TOKEN_SAFETY_ID]: {
    high: 'Treat this token as unsafe until the issues above are fixed.',
    elevated: 'Read the findings above before you trade this token.',
    low: 'No blocking issues found. Permissions and holders can change, so check again before a large trade.',
  },
  'pb.solana.token_safety_batch': {
    high: 'Run Token Safety Check on each high-risk token before you trade it.',
    elevated: 'Run Token Safety Check on the flagged tokens before you trade them.',
    low: 'No blocking issues found in this batch.',
  },
  'pb.solana.launch_triage': {
    high: 'Run Token Safety Check on a pool’s token before you trade it. New pools change fast.',
    elevated: 'Run Token Safety Check on a pool’s token before you trade it. New pools change fast.',
    low: 'Run Token Safety Check on a pool’s token before you trade it. New pools change fast.',
  },
  'pb.solana.pre_trade_check': {
    high: 'Hold this swap until the issues above are fixed.',
    elevated: 'Read the findings above before you send this swap.',
    low: 'The quote checks out. Quotes change, so send soon or check again.',
  },
  'pb.solana.price_sanity': {
    high: 'Do not rely on a single price here. The sources disagree too much.',
    elevated: 'Use the executable quote, not the listed price.',
    low: 'Listed and executable prices agree.',
  },
  'pb.solana.peg_health': {
    high: 'The peg is under stress. Large sales would lose value right now.',
    elevated: 'Check the sale sizes above before you sell a large amount.',
    low: 'The token holds its $1 peg at the sizes checked.',
  },
  'pb.solana.yield_check': {
    high: 'Withdrawals are tight. Money deposited now may not come out quickly.',
    elevated: 'Part of this yield depends on rewards or limited liquidity. Read the findings above.',
    low: 'The rate and withdrawal limits look normal.',
  },
  'pb.solana.pool_move_explain': {
    high: 'Read the findings above before you trade this pool.',
    elevated: 'Read the findings above before you trade this pool.',
    low: 'The move matches normal trading in this pool.',
  },
  'pb.solana.transfer_preflight': {
    high: 'Do not send yet. Check the recipient address first.',
    elevated: 'Confirm the recipient address with its owner before you send.',
    low: 'The recipient checks out.',
  },
  'pb.solana.tx_preflight': {
    high: 'Do not sign this transaction.',
    elevated: 'Check the balance changes above before you sign.',
    low: 'The simulation looks normal. Confirm the balance changes match what you expect, then sign.',
  },
  'pb.solana.exit_check': {
    high: 'Selling this size now would lose a large share to price impact.',
    elevated: 'Selling this size has a noticeable cost. Compare a smaller size.',
    low: 'You can sell this size at a small cost.',
  },
  'pb.solana.wallet_health': {
    high: 'Revoke the risky approvals listed above.',
    elevated: 'Review the approvals and holdings flagged above.',
    low: 'No problems found in this wallet.',
  },
  'pb.solana.lst_health': {
    high: 'The token trades well below its SOL backing. Exits are costly now.',
    elevated: 'Compare the sell quote with the SOL backing before you exit.',
    low: 'The staking token matches its SOL backing.',
  },
};
// NodeX only checks. On review the agent asks its owner, unless the server opened an approval request (V2).
const GUARD_NEXT = {
  allow: 'Your agent can go ahead.',
  review: 'Check the reasons with your agent before it goes ahead.',
  deny: 'Your agent should not take this action.',
};
const GUARD_REVIEW_WITH_APPROVAL = 'Approve or reject this in the NodeX dashboard. Your agent waits until then.';

// The one action a reader should take, from the Playbook's own grade.
export function nextStep(toolId, data, decision) {
  if (toolId === 'pb.solana.guard') return decision?.verdict === 'review' && decision?.approval ? GUARD_REVIEW_WITH_APPROVAL : GUARD_NEXT[decision?.verdict] ?? null;
  if (!data?.playbook || !Object.hasOwn(NEXT_STEPS, toolId)) return null;
  if (data.status === 'failed') return 'Run the check again.';
  if (data.status === 'no_data') return 'Check the input and try again.';
  if (data.riskLevel === 'unknown' || !Object.hasOwn(NEXT_STEPS[toolId], data.riskLevel)) return 'Some checks could not finish. Run it again before you rely on the result.';
  return NEXT_STEPS[toolId][data.riskLevel];
}

function playbookView(toolId, data, decision, approval) {
  if (!Object.hasOwn(PLAYBOOK_CARDS, toolId)) return null;
  const view = PLAYBOOK_CARDS[toolId]({
    ...data,
    subject: isObject(data.subject) ? data.subject : {},
    summary: isObject(data.summary) ? data.summary : {},
  }, decision, approval);
  view.metrics = view.metrics.filter(({ value }) => value !== 'Unavailable');
  view.sections = view.sections.filter((section) => {
    if (!section) return false;
    if (section.chart) return true;
    if (section.entries) return section.entries.some((entry) => entry.slice(1).some((value) => value !== null));
    return (section.bars ?? section.lines).length > 0;
  });
  const findings = items(data.signals).filter(({ severity, title }) =>
    (severity === 'critical' || severity === 'warning') && text(title) && title !== view.headline,
  );
  const inlineFindings = view.presentation === 'market-outlook' ? [] : findings.filter(({ id }) =>
    view.presentation !== 'token-safety' || !['mint_authority', 'freeze_authority'].includes(id),
  ).slice(0, 2);
  view.findings = decision ? [] : inlineFindings.map(({ title }) => title);
  const otherFindings = findings.filter((item) => !inlineFindings.includes(item)).slice(0, 6);
  if (!decision && otherFindings.length) view.sections.push(lines('Other findings', otherFindings.map(({ title }) => title), true));
  const checks = crossChecks(data.checks);
  view.checks = checks.slice(0, CHECKS_SHOWN);
  if (checks.length > CHECKS_SHOWN) {
    view.sections.push(table('More cross-checks', ['Field', 'Result'], checks.slice(CHECKS_SHOWN).map(({ label, value }) => [label, value]), true));
  }
  view.next = nextStep(toolId, data, decision);
  return view;
}

function runRows(data, run, outcome) {
  const sources = answeredSources(data, run, outcome);
  const status = capitalize(run?.status ?? outcome?.status ?? data?.status) ?? 'Unknown';
  const rows = [{ label: 'Status', value: status, ...(/failed|abandoned/i.test(status) ? { tone: 'bad' } : {}) }];
  const subject = text(data?.subject?.tokenAddress) ?? text(data?.address) ?? text(data?.subject?.address);
  if (subject) rows.push({ label: 'Subject', value: shortAddress(subject) });
  if (sources.length) rows.push({ label: 'Sources', value: sources.join(' · ') });
  const error = outcome?.error ?? run?.error;
  if (isObject(error) && text(error.message)) rows.push({ label: 'Error', value: error.message, tone: 'bad' });
  return rows;
}

function noteFor(run) {
  return run?.mode === 'test' ? 'Sandbox data' : 'Result reflects data at the time of the check.';
}

// What the card shows for one tool result. Pure, so tests can check it against real NodeX results.
export function cardModel(result) {
  const payload = readPayload(result);
  if (!payload) return { title: 'NodeX', price: null, rows: [{ label: 'Result', value: 'No readable result', tone: 'muted' }], grade: null, receipt: null, note: null };
  const run = isObject(payload.run) ? payload.run : null;
  if (!run && isObject(payload.error)) {
    return { title: 'NodeX', price: null, rows: [{ label: 'Error', value: text(payload.error.message) ?? text(payload.error.code) ?? 'The call failed', tone: 'bad' }], grade: null, receipt: null, note: null };
  }
  const outcome = run ? run.result : payload;
  const data = isObject(outcome?.data) ? outcome.data : null;
  const toolId = text(run?.toolId) ?? text(data?.playbook?.id);
  const decision = payload.decision ?? outcome?.decision;
  const guardWithoutEvidence = toolId === 'pb.solana.guard' && isObject(decision);
  const view = (data && data.playbook?.id === toolId) || guardWithoutEvidence
    ? playbookView(toolId, data ?? {}, decision, payload.approval)
    : null;
  const sources = view ? answeredSources(data, run, outcome) : [];
  const coverage = view && Object.hasOwn(COVERAGE, data?.status) ? COVERAGE[data.status] : null;
  const rows = view ? [] : runRows(data, run, outcome);
  return {
    title: text(data?.playbook?.name) ?? text(run?.toolName) ?? toolId ?? 'NodeX run',
    price: priceLabel(run),
    rows,
    view,
    sources,
    coverage,
    grade: view?.decision ?? (toolId === 'pb.solana.launch_triage' ? null : grade(data)),
    attribution: sources.includes('CoinGecko') ? { label: 'Data by CoinGecko', url: 'https://www.coingecko.com/en/api/' } : null,
    receipt: receiptLabel(run),
    note: data?.playbook ? noteFor(run) : null,
  };
}

// Browser side: a minimal MCP Apps view. It asks the host to initialize, then renders each tool result.
function mount() {
  const root = document.documentElement;
  const byId = (id) => document.getElementById(id);
  const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const pending = new Map();
  let nextId = 1;
  let lastHeight = 0;
  let activeChart;

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    post({ id, method, params });
  });

  function applyContext(context) {
    if (!isObject(context)) return;
    const variables = context.styles?.variables;
    const font = variables?.['--font-sans'];
    if (typeof font === 'string' && font.length < 300) root.style.setProperty('--host-sans', font);
    activeChart?.updateTheme();
  }

  function reportSize() {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height === lastHeight) return;
    lastHeight = height;
    post({ method: 'ui/notifications/size-changed', params: { height } });
  }

  function node(tag, className, value) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined && value !== null) setDisplayText(element, String(value));
    return element;
  }

  function setDisplayText(element, value, exact) {
    const full = fullDecimal(value);
    element.textContent = value;
    if (exact && exact !== value) element.title = exact;
    else if (full !== value) element.title = full;
    else element.removeAttribute('title');
    if (full === value) return;
    const visible = document.createElement('span');
    visible.textContent = value;
    visible.setAttribute('aria-hidden', 'true');
    const spoken = document.createElement('span');
    spoken.className = 'tc-visually-hidden';
    spoken.textContent = full;
    element.replaceChildren(visible, spoken);
  }

  function renderTable(section, entries) {
    const scroller = node('div', 'tc-table-scroll');
    const tableNode = node('table', 'tc-table');
    tableNode.setAttribute('aria-label', section.title);
    const header = node('tr');
    for (const column of section.columns) {
      const cell = node('th', null, column);
      cell.scope = 'col';
      header.append(cell);
    }
    const head = node('thead');
    head.append(header);
    const body = node('tbody');
    for (const entry of entries) {
      const row = node('tr');
      for (const value of entry) {
        const cell = node('td');
        if (isObject(value)) cell.append(node('span', `grade tone-${value.tone}`, value.label));
        else setDisplayText(cell, String(value ?? '—'));
        row.append(cell);
      }
      body.append(row);
    }
    tableNode.append(head, body);
    scroller.append(tableNode);
    return scroller;
  }

  function renderBars(entries, max) {
    const list = node('ul', 'tc-bars');
    for (const { label, value, amount, tone } of entries) {
      const item = node('li', 'tc-bar-row');
      const legend = node('div', 'tc-bar-legend');
      legend.append(node('span', null, label), node('strong', null, value));
      const meter = node('meter', tone ? `tone-${tone}` : null);
      meter.min = 0;
      meter.max = max;
      meter.value = Math.min(amount, max);
      meter.setAttribute('aria-label', `${label}: ${value}`);
      item.append(legend, meter);
      list.append(item);
    }
    return list;
  }

  function renderCandles(panel, chart, title) {
    const { timeframe, candles, levels, observedCount, source } = chart;
    const figure = node('figure', 'tc-chart');
    const frame = node('div', 'tc-chart-frame');
    const readout = node('div', 'tc-chart-candle');
    readout.setAttribute('aria-live', 'off');
    const toolbar = node('div', 'tc-chart-toolbar');
    const actions = node('div', 'tc-chart-actions');
    const expand = node('button', 'tc-chart-expand', 'Expand chart');
    expand.type = 'button';
    expand.setAttribute('aria-controls', 'outlook-chart-plot');
    expand.setAttribute('aria-expanded', 'false');
    expand.addEventListener('click', () => {
      const expanded = expand.getAttribute('aria-expanded') !== 'true';
      figure.dataset.expanded = String(expanded);
      expand.setAttribute('aria-expanded', String(expanded));
      expand.textContent = expanded ? 'Collapse chart' : 'Expand chart';
    });
    const time = node('span', 'tc-chart-time');
    const reset = node('button', 'tc-chart-reset', 'Reset view');
    reset.type = 'button';
    actions.append(reset, expand);
    toolbar.append(node('h2', null, title), actions);
    const fields = node('dl', 'tc-chart-ohlc');
    const values = ['Open', 'High', 'Low', 'Close'].map((label) => {
      const field = node('div');
      const value = node('dd');
      field.append(node('dt', null, label), value);
      fields.append(field);
      return value;
    });
    const gap = node('p', 'tc-chart-gap', 'No candle for this interval');
    const announce = node('div', 'tc-visually-hidden');
    announce.setAttribute('role', 'status');
    const plot = node('div', 'tc-chart-plot');
    plot.id = 'outlook-chart-plot';
    plot.tabIndex = 0;
    plot.setAttribute('role', 'group');
    plot.setAttribute('aria-label', `${OUTLOOK_TIMEFRAMES[timeframe].modifier} candlesticks in US dollars. Use left and right arrow keys to inspect intervals.`);
    const { format } = outlookChartPrices(candles);
    function updateReadout(bar) {
      const hasPrice = Number.isFinite(bar.close);
      time.textContent = outlookCandleTime(bar.time);
      readout.dataset.gap = String(!hasPrice);
      const prices = hasPrice ? [bar.open, bar.high, bar.low, bar.close] : [];
      values.forEach((value, index) => {
        const price = prices[index];
        setDisplayText(value, price === undefined ? '' : format(price), exactUsd(price));
      });
      if (document.activeElement === plot) {
        const spoken = prices.map(exactUsd);
        announce.textContent = hasPrice
          ? `${time.textContent}. Open ${spoken[0]}, high ${spoken[1]}, low ${spoken[2]}, close ${spoken[3]}.`
          : `${time.textContent}. ${gap.textContent}.`;
      }
    }
    updateReadout(candles.findLast(({ close }) => Number.isFinite(close)));
    readout.append(time, fields, gap);
    frame.append(toolbar, readout, plot, announce);
    const caption = node('figcaption', 'tc-chart-caption');
    if (levels.length) {
      const legend = node('ul', 'tc-chart-legend');
      for (const { label, value, kind, price } of levels) {
        const item = node('li');
        const swatch = node('span', `tc-chart-swatch tc-level-${kind}`);
        swatch.setAttribute('aria-hidden', 'true');
        const number = node('strong');
        setDisplayText(number, value, exactUsd(price));
        item.append(swatch, node('span', null, label), number);
        legend.append(item);
      }
      caption.append(legend);
    }
    const credits = node('div', 'tc-chart-credit');
    for (const [label, url] of [
      ['Chart by TradingView Lightweight Charts™', 'https://www.tradingview.com/'],
    ]) {
      const link = node('a', null, label);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      credits.append(link);
    }
    const coverage = `${source} · USD · CoinGecko · ${observedCount}/${candles.length} candles`;
    caption.append(node('p', 'tc-chart-source', coverage), credits);
    if (observedCount < candles.length) caption.append(node('p', 'tc-chart-source', 'Blank intervals have no candle.'));
    figure.append(frame, caption);
    panel.append(figure);
    try {
      const mounted = mountOutlookChart(plot, chart, updateReadout);
      activeChart = mounted;
      reset.addEventListener('click', mounted.reset);
    } catch {
      reset.hidden = true;
      expand.hidden = true;
      plot.hidden = true;
      frame.append(node('p', 'tc-chart-gap', 'Interactive chart unavailable.'));
    }
  }

  function renderSection(section) {
    const panel = node('section', 'tc-section');
    panel.append(node('h2', null, section.title));
    if (section.lines) {
      const list = node('ul', 'tc-findings');
      list.append(...section.lines.map((value) => node('li', null, value)));
      panel.append(list);
      return panel;
    }
    const entries = section.entries ?? section.bars;
    const max = section.bars ? section.scale ?? Math.max(1, ...entries.map(({ amount }) => amount)) : null;
    panel.append(section.entries ? renderTable(section, entries) : renderBars(entries, max));
    return panel;
  }

  function show(id, value) {
    const element = byId(id);
    element.textContent = value ?? '';
    element.hidden = !value;
  }

  function renderView(view) {
    activeChart?.remove();
    activeChart = undefined;
    show('caption', view?.caption);
    show('headline', view?.headline ?? view?.empty);
    const dashboard = byId('dashboard');
    const details = byId('details-content');
    byId('card').dataset.presentation = view?.presentation ?? '';
    dashboard.replaceChildren();
    details.replaceChildren();
    if (!view) return;
    if (view.metrics.length) {
      const list = node('dl', 'tc-metrics');
      for (const { label, value, tone, wide, exact } of view.metrics) {
        const metric = node('div', wide ? 'tc-metric tc-metric-wide' : 'tc-metric');
        const result = node('dd', tone ? `tone-${tone}` : null);
        setDisplayText(result, value, exact);
        metric.append(node('dt', null, label), result);
        list.append(metric);
      }
      dashboard.append(list);
    }
    if (view.findings.length) {
      const alert = renderSection(lines('What to check', view.findings));
      alert.classList.add('tc-alert');
      dashboard.append(alert);
    }
    if (view.next) {
      const next = node('p', 'tc-next');
      next.append(node('strong', null, 'What to do'), node('span', null, view.next));
      dashboard.append(next);
    }
    if (view.checks?.length) {
      const panel = node('section', 'tc-section');
      panel.append(node('h2', null, 'Cross-checked'));
      const list = node('ul', 'tc-checks');
      for (const { label, value, tone } of view.checks) {
        const item = node('li');
        item.append(node('span', null, label), node('em', `tone-${tone}`, value));
        list.append(item);
      }
      panel.append(list);
      (view.presentation ? details : dashboard).append(panel);
    }
    for (const section of view.sections) {
      const parent = section.detail ? details : dashboard;
      // Attach the chart before mounting so it measures the host's actual width.
      if (section.chart) {
        const panel = node('section', 'tc-section');
        parent.append(panel);
        renderCandles(panel, section.chart, section.title);
      } else parent.append(renderSection(section));
    }
  }

  function render(model) {
    renderView(model.view);
    byId('title').textContent = model.title;
    show('price', model.price);
    show('coverage', model.coverage);
    show('grade', model.grade?.label);
    byId('grade').className = model.grade ? `grade tone-${model.grade.tone}` : 'grade';
    show('receipt', model.receipt);
    show('note', model.note);
    const credit = byId('credit');
    credit.hidden = !model.attribution;
    if (model.attribution) {
      credit.textContent = model.attribution.label;
      credit.href = model.attribution.url;
    }
    byId('foot').hidden = !model.price && !model.receipt && !model.note;
    byId('rows').replaceChildren(...model.rows.map(({ label, value, tone }) => {
      const row = node('div', 'tc-row');
      row.append(node('span', null, label), node('em', tone ? `tone-${tone}` : null, value));
      return row;
    }));

    const details = byId('details-content');
    if (model.sources?.length) {
      const source = node('p', 'tc-source');
      source.append(node('strong', null, 'Sources'), node('span', null, model.sources.join(' · ')));
      details.append(source);
    }
    byId('details').hidden = !details.childElementCount;
    setDetailsOpen(false);
    byId('card').setAttribute('aria-busy', 'false');
  }

  function setDetailsOpen(open) {
    const toggle = byId('details-toggle');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Hide details and sources' : 'Show details and sources';
    byId('details-content').hidden = !open;
  }

  function waiting(message, busy = false) {
    renderView(null);
    for (const id of ['grade', 'price', 'coverage', 'receipt', 'note']) show(id, null);
    byId('foot').hidden = true;
    byId('details').hidden = true;
    byId('rows').replaceChildren(node('p', 'tc-wait', message));
    byId('card').setAttribute('aria-busy', String(busy));
  }

  function handle(message) {
    if (message.id !== undefined && message.method === undefined) {
      const call = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) call?.reject(message.error);
      else call?.resolve(message.result);
      return;
    }
    switch (message.method) {
      case 'ui/notifications/tool-input':
        if (message.params?.arguments?.toolId === TOKEN_SAFETY_ID) byId('title').textContent = 'Token Safety Check';
        waiting('Running the check…', true);
        break;
      case 'ui/notifications/tool-result':
        render(cardModel(message.params));
        break;
      case 'ui/notifications/tool-cancelled':
        waiting('The run was cancelled.');
        break;
      case 'ui/notifications/host-context-changed':
        applyContext(message.params);
        break;
      case 'ui/resource-teardown':
        activeChart?.remove();
        activeChart = undefined;
        post({ id: message.id, result: {} });
        break;
      case 'ping':
        post({ id: message.id, result: {} });
        break;
      default:
        if (message.id !== undefined) post({ id: message.id, error: { code: -32601, message: 'Method not found' } });
    }
    reportSize();
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || !isObject(event.data) || event.data.jsonrpc !== '2.0') return;
    handle(event.data);
  });
  byId('details-toggle').addEventListener('click', () => {
    setDetailsOpen(byId('details-toggle').getAttribute('aria-expanded') !== 'true');
  });
  new ResizeObserver(reportSize).observe(document.body);
  request('ui/initialize', {
    appInfo: { name: 'NodeX run card', version: '4.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] },
    protocolVersion: UI_PROTOCOL_VERSION,
  }).then((result) => {
    applyContext(result?.hostContext);
    post({ method: 'ui/notifications/initialized', params: {} });
  }, () => waiting('This app could not connect to the host.'));
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && window.parent !== window) mount();
