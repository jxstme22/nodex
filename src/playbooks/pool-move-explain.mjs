import { AppError } from '../errors.mjs';
import { POOL_MOVE_TOOLS } from '../tools/pool-move.mjs';
import { compareNumbers, ensureKeys, invalid, number, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { readJupiterPrices } from './sources.mjs';

export const POOL_MOVE_EXPLAIN_ID = 'pb.solana.pool_move_explain';
const [briefTool] = POOL_MOVE_TOOLS;
const HOUR = 3_600_000;
const CROSS_CHECK_WINDOW_MS = 2 * HOUR;

export const POOL_MOVE_THRESHOLDS = Object.freeze({
  priceMovePct: { warning: 50 },
  largestTradeSharePct: { warning: 50 },
  anomalousSharePct: { warning: 20 },
  liquidityRemovedPct: { warning: 20, critical: 50 },
  closeVsJupiterPct: 5,
  minTradesForConcentration: 3,
});

function tradeFlow(trades) {
  const entries = trades?.entries ?? [];
  let buyUsd = 0; let sellUsd = 0; let largest = 0; let total = 0; let buys = 0; let sells = 0;
  for (const trade of entries) {
    const volume = number(trade.volumeUsd) ?? 0;
    if (trade.kind === 'buy') { buys++; buyUsd += volume; } else { sells++; sellUsd += volume; }
    total += volume;
    largest = Math.max(largest, volume);
  }
  return {
    trades: entries.length, buys, sells, buyUsd: round(buyUsd), sellUsd: round(sellUsd), netUsd: round(buyUsd - sellUsd),
    largestTradeUsd: round(largest), largestTradeSharePct: total > 0 ? round((largest / total) * 100) : null,
    anomalous: trades?.reportedAnomalousCount ?? 0, complete: trades?.pageCoverage === 'last_page',
  };
}

function liquidityFlow(liquidity, reserveUsd) {
  if (!liquidity) return null;
  let addedUsd = 0; let removedUsd = 0;
  for (const event of liquidity.entries ?? []) {
    const volume = number(event.volumeUsd) ?? 0;
    if (event.kind === 'remove') removedUsd += volume; else addedUsd += volume;
  }
  const base = (reserveUsd ?? 0) + removedUsd;
  return { events: liquidity.entries?.length ?? 0, addedUsd: round(addedUsd), removedUsd: round(removedUsd), removedPct: base > 0 ? round((removedUsd / base) * 100) : null };
}

function prepareBrief(input, before) {
  return briefTool.prepare({ poolAddress: input.poolAddress, before, lookbackHours: input.lookbackHours, includeLiquidity: true, confirmTransactions: true });
}

export async function explainPoolMove(input, client) {
  const before = input.before ?? new Date().toISOString();
  let brief;
  let failure = null;
  try {
    brief = await prepareBrief(input, before)(client);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    failure = error;
  }
  const data = brief?.data ?? null;
  const coverage = (data?.coverage ?? failure?.details?.coverage ?? []).map((item) => ({ id: item.sourceId, ...item }));
  const windowEnd = data ? Date.parse(data.window.endExclusive) : null;
  const recent = windowEnd !== null && Date.now() - windowEnd <= CROSS_CHECK_WINDOW_MS;
  const baseToken = data?.pool?.baseTokenAddress ?? null;
  const jupiter = recent && baseToken ? await readJupiterPrices(client, [baseToken], POOL_MOVE_EXPLAIN_ID) : null;
  if (jupiter && jupiter.coverage.status !== 'skipped') coverage.push(jupiter.coverage);

  const candles = data?.candles ?? null;
  const flow = tradeFlow(data?.trades);
  const liquidity = liquidityFlow(data?.liquidity, number(data?.pool?.reserveUsd));
  const finality = data?.transactionStatuses?.statuses ?? [];
  const signals = [];

  if (!candles?.entries?.length) {
    signals.push(signal({ id: 'evidence', core: true, severity: 'unknown', title: failure ? `Pool evidence could not be read (${failure.code}).` : 'No closed hourly candles were found for this window.', sources: ['coingecko_candles'] }));
  } else {
    signals.push(signal({ id: 'evidence', core: true, severity: 'ok', title: `${candles.entries.length} of ${candles.expectedCandles} closed hourly candles were observed.`, value: candles.entries.length, sources: ['coingecko_candles'] }));
  }
  const change = number(candles?.changePct);
  if (change !== null) {
    signals.push(signal({
      id: 'price_move', severity: Math.abs(change) >= POOL_MOVE_THRESHOLDS.priceMovePct.warning ? 'warning' : 'info',
      title: `The price moved ${round(change)}% from ${candles.startPriceUsd} to ${candles.endPriceUsd} USD in the window.`,
      value: round(change), threshold: POOL_MOVE_THRESHOLDS.priceMovePct, sources: ['coingecko_candles'],
    }));
  }
  if (flow.trades) {
    const direction = flow.netUsd > 0 ? 'net buying' : flow.netUsd < 0 ? 'net selling' : 'balanced flow';
    signals.push(signal({
      id: 'trade_flow', severity: 'info',
      title: `${flow.buys} buys (${flow.buyUsd} USD) and ${flow.sells} sells (${flow.sellUsd} USD) in ${flow.complete ? 'all' : 'a sample of'} ${flow.trades} trades: ${direction}.`,
      value: { buyUsd: flow.buyUsd, sellUsd: flow.sellUsd, netUsd: flow.netUsd }, sources: ['coingecko_trades'],
    }));
    if (flow.trades >= POOL_MOVE_THRESHOLDS.minTradesForConcentration && flow.largestTradeSharePct !== null) {
      signals.push(signal({
        id: 'largest_trade_share', severity: flow.largestTradeSharePct >= POOL_MOVE_THRESHOLDS.largestTradeSharePct.warning ? 'warning' : 'info',
        title: `The largest trade was ${flow.largestTradeUsd} USD, ${flow.largestTradeSharePct}% of observed volume.`,
        value: flow.largestTradeSharePct, threshold: POOL_MOVE_THRESHOLDS.largestTradeSharePct, sources: ['coingecko_trades'],
      }));
    }
    if (flow.anomalous) {
      const share = round((flow.anomalous / flow.trades) * 100);
      signals.push(signal({
        id: 'anomalous_trades', severity: share >= POOL_MOVE_THRESHOLDS.anomalousSharePct.warning ? 'warning' : 'info',
        title: `CoinGecko flags ${flow.anomalous} of ${flow.trades} observed trades as anomalous.`, value: share, threshold: POOL_MOVE_THRESHOLDS.anomalousSharePct, sources: ['coingecko_trades'],
      }));
    }
  }
  if (liquidity) {
    const { warning, critical } = POOL_MOVE_THRESHOLDS.liquidityRemovedPct;
    const removed = liquidity.removedPct;
    signals.push(signal({
      id: 'liquidity_change', severity: removed === null ? 'info' : removed >= critical ? 'critical' : removed >= warning ? 'warning' : 'ok',
      title: `${liquidity.events} liquidity events: ${liquidity.addedUsd} USD added and ${liquidity.removedUsd} USD removed${removed === null ? '' : ` (${removed}% of the reserve)`}.`,
      value: { addedUsd: liquidity.addedUsd, removedUsd: liquidity.removedUsd, removedPct: removed }, threshold: { warning, critical }, sources: ['coingecko_liquidity_events'],
    }));
  } else if (data) {
    const reason = coverage.find(({ id }) => id === 'coingecko_liquidity_events')?.reason ?? 'unavailable';
    signals.push(signal({ id: 'liquidity_change', severity: 'info', title: `Liquidity events were not checked (${reason}).`, sources: ['coingecko_liquidity_events'] }));
  }
  if (finality.length) {
    const failed = finality.filter(({ outcome }) => outcome === 'failed').length;
    const finalized = finality.filter(({ confirmationStatus }) => confirmationStatus === 'finalized').length;
    signals.push(signal({
      id: 'onchain_confirmation', severity: 'info',
      title: `Solana RPC confirms ${finalized} of ${finality.length} sampled transactions as finalized${failed ? `; ${failed} failed on-chain` : ''}.`,
      value: { sampled: finality.length, finalized, failed }, sources: ['solana_signature_statuses'],
    }));
  }

  const jupiterPrice = jupiter?.data?.get(baseToken);
  const closeCheck = compareNumbers('baseTokenPriceUsd', {
    coingeckoLastClose: number(candles?.endPriceUsd), jupiterNow: jupiterPrice?.priced ? jupiterPrice.usdPrice : null,
  }, { tolerancePct: POOL_MOVE_THRESHOLDS.closeVsJupiterPct, note: 'Last closed candle on this pool versus Jupiter’s aggregate price now. Only compared for windows that ended in the last two hours.' });
  if (closeCheck.agree === false) {
    signals.push(signal({ id: 'price_cross_check', severity: 'warning', title: `This pool’s last close and Jupiter’s current price differ by ${closeCheck.spreadPct}%. The pool may be off-market or the price kept moving.`, value: closeCheck.spreadPct, threshold: { tolerancePct: POOL_MOVE_THRESHOLDS.closeVsJupiterPct }, sources: ['coingecko_candles', 'jupiter-price'] }));
  }

  const finalizedCount = finality.filter(({ confirmationStatus }) => confirmationStatus === 'finalized').length;
  const confirmCheck = compareNumbers('sampledTransactions', { coingecko: finality.length || null, solanaFinalized: finality.length ? finalizedCount : null }, {
    tolerancePct: 0, note: 'Transactions CoinGecko reported for this window versus the same signatures finalized on Solana (successful or failed).',
  });
  const status = !data ? 'failed' : data.status === 'no_data' ? 'no_data' : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  return {
    status,
    subject: { network: 'solana', poolAddress: input.poolAddress, before, lookbackHours: input.lookbackHours },
    summary: {
      pool: data?.pool ? { name: data.pool.name, dex: data.pool.dex, baseTokenAddress: data.pool.baseTokenAddress, quoteTokenAddress: data.pool.quoteTokenAddress, reserveUsd: number(data.pool.reserveUsd) } : null,
      window: data?.window ?? null,
      price: candles ? { startUsd: candles.startPriceUsd, endUsd: candles.endPriceUsd, changePct: change === null ? null : round(change), candles: candles.entries.length } : null,
      trades: flow,
      liquidity,
      confirmations: finality.length ? { sampled: finality.length, failed: finality.filter(({ outcome }) => outcome === 'failed').length } : null,
    },
    signals,
    checks: [...(finality.length ? [confirmCheck] : []), ...(closeCheck.agree === null && !recent ? [] : [closeCheck])],
    coverage,
    caveats: [
      'Trade and liquidity figures describe what CoinGecko returned for the window, capped at 50 events each. They are observations, not a cause.',
      'Solana RPC confirms finality for a sample of up to 8 transaction signatures.',
      ...(data?.notes ?? []),
    ],
    details: { brief: data, jupiter: jupiterPrice ?? null, error: failure ? { code: failure.code, message: failure.message } : null },
  };
}

const LOOKBACK = briefTool.inputSchema.properties.lookbackHours;

export const POOL_MOVE_EXPLAIN = {
  id: POOL_MOVE_EXPLAIN_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Pool Move Explainer',
  description: 'Why did this Solana pool move? Summarizes the price change, buy and sell flow, the largest trade, anomalous trades, and liquidity added or removed in a closed hourly window, confirms a sample of transactions on-chain, and checks the last close against Jupiter.',
  tags: ['playbook', 'solana', 'pool', 'price move', 'why it moved', 'pump', 'dump', 'liquidity removed', 'rug', 'trades', 'whale', 'explain'],
  provider: 'cryptonode',
  sourceProviders: ['coingecko', 'solana', 'jupiter'],
  requiredSourceProviders: ['coingecko'],
  sourceSelection: true,
  maxProviderCalls: briefTool.maxProviderCalls + 1,
  endpoint: 'POST /v1/runs',
  required: ['poolAddress'],
  input: {
    poolAddress: 'Solana pool address', before: 'RFC 3339 cutoff (optional, default now)',
    lookbackHours: `${LOOKBACK.minimum}–${LOOKBACK.maximum} hours (optional, default ${LOOKBACK.default})`, format: 'compact (default) or full',
  },
  examples: [{ poolAddress: 'BW6QDjTJVoAZ54niFH7Wr7fcKBWcx6VHpmESXJ8FguUp', lookbackHours: 6 }],
  inputSchema: {
    type: 'object',
    properties: {
      poolAddress: briefTool.inputSchema.properties.poolAddress,
      before: briefTool.inputSchema.properties.before,
      lookbackHours: LOOKBACK,
      format: FORMAT_SCHEMA,
    },
    required: ['poolAddress'], additionalProperties: false,
  },
  composes: ['cn.solana.pool_move_brief', 'jup.price'],
  providerRequirements: () => ({ mode: 'all', providers: ['coingecko'] }),
  prepare(input) {
    ensureKeys(input, ['poolAddress', 'before', 'lookbackHours', 'format']);
    const lookbackHours = input.lookbackHours ?? LOOKBACK.default;
    if (input.before !== undefined && typeof input.before !== 'string') throw invalid('before must be an RFC 3339 timestamp.');
    const options = { poolAddress: input.poolAddress, before: input.before, lookbackHours };
    prepareBrief(options, input.before ?? new Date().toISOString()); // validates the inputs now
    const format = readFormat(input.format);
    return async (client) => playbookResult(POOL_MOVE_EXPLAIN, { ...(await explainPoolMove(options, client)), format });
  },
};
