// Research only. Compose existing V1 results without registering tools or scheduling work.
// Initialize the shared Playbook registry before reading its threshold modules.
import '../src/registry.mjs';
import { EXIT_CHECK_ID, EXIT_CHECK_THRESHOLDS as limits } from '../src/playbooks/exit-check.mjs';
import { WALLET_HEALTH_ID } from '../src/playbooks/wallet-health.mjs';
import { USDC } from '../src/playbooks/sources.mjs';
import { reference } from '../src/web/investigation-agent.js';

const rounded = (n, digits = 2) => Number(n.toFixed(digits));
const positive = n => Number.isFinite(n) && n > 0;
const issues = data => (data.signals ?? [])
  .filter(s => ['warning', 'critical', 'unknown'].includes(s.severity)).map(s => s.id);

function readQuote(data) {
  const quote = data.summary?.exit;
  const position = data.summary?.position;
  const price = data.checks?.find(c => c.field === 'priceUsd');
  const route = data.signals?.find(s => s.id === 'exit_route');
  if (route?.severity === 'critical' && quote?.receivedUsd == null) return {reason:'no_route_reported'};
  if (data.status !== 'complete' || route?.severity !== 'ok' || !positive(quote?.receivedUsd)
      || !positive(position?.notionalUsd) || !Number.isFinite(quote.costBps)
      || !Number.isFinite(quote.sizeSlippageBps)) return {reason:'incomplete_quote'};
  if (price?.agree !== true || !positive(price.values?.coingecko)
      || reference(data) === 'Unknown') return {reason:'unconfirmed_price'};
  return {
    listedUsd:position.notionalUsd, proceedsUsd:quote.receivedUsd, gapBps:quote.costBps,
    sizePenaltyBps:quote.sizeSlippageBps, source:reference(data), route:quote.route,
  };
}

// Only compare explicit token quantities. Two requests for the same USD size can sell different amounts.
export function compareExits(before, after) {
  const a = before.subject, b = after.subject;
  const receipts = [before.runId, after.runId].filter(Boolean);
  const report = {receipts, times:[before.generatedAt, after.generatedAt], flags:issues(after)};
  const stop = reason => ({...report, status:'review', reason});
  if ([before, after].some(r => r.playbook?.id !== EXIT_CHECK_ID || r.subject?.network !== 'solana'
      || !r.subject.tokenAddress || !positive(r.subject.amount) || r.subject.exitTo !== 'USDC')
      || a.tokenAddress !== b.tokenAddress || a.amount !== b.amount) return stop('different_position');
  if (before.playbook.version !== after.playbook.version || before.playbook.revision !== after.playbook.revision)
    return stop('method_changed');
  if (!(Date.parse(after.generatedAt) > Date.parse(before.generatedAt))
      || (before.runId && before.runId === after.runId)) return stop('no_new_observation');
  const first = readQuote(before), last = readQuote(after);
  if (last.reason || first.reason) return stop(last.reason ?? 'missing_baseline');
  if (first.source !== last.source) return stop('reference_changed');
  const crossings = [];
  for (const [field, thresholds] of [['gapBps',limits.exitCostBps],['sizePenaltyBps',limits.sizeSlippageBps]]) {
    for (const [severity, threshold] of Object.entries(thresholds)) {
      if (first[field] < threshold && last[field] >= threshold) crossings.push({field,severity,threshold});
    }
  }
  return {
    ...report, status:crossings.length || report.flags.length ? 'review' : 'compared',
    position:a, first, last, crossings,
    lastTradeTimes:[before.summary.lastTradeAt ?? null,after.summary.lastTradeAt ?? null],
    listedChangeUsd:rounded(last.listedUsd-first.listedUsd),
    proceedsChangeUsd:rounded(last.proceedsUsd-first.proceedsUsd),
    gapChangeBps:rounded(last.gapBps-first.gapBps,1),
    sizePenaltyChangeBps:rounded(last.sizePenaltyBps-first.sizePenaltyBps,1),
    routeLabelsChanged:JSON.stringify(first.route) !== JSON.stringify(last.route),
  };
}

// The wallet result contains up to 20 priced token accounts. Never silently combine a partial mint.
export async function reviewWallet(walletAddress, run) {
  const data = await run(WALLET_HEALTH_ID, {walletAddress});
  const summary = data.summary;
  if (data.playbook?.id !== WALLET_HEALTH_ID || data.subject?.walletAddress !== walletAddress
      || data.subject.network !== 'solana' || data.status !== 'complete' || !Array.isArray(summary?.holdings)
      || summary.truncated || summary.holdings.length + summary.unpricedCount !== summary.tokenAccounts?.withBalance)
    return {status:'review',reason:'incomplete_holdings',receipt:data.runId};
  const groups = new Map();
  for (const {mint, amount, valueUsd} of summary.holdings) {
    if (!mint || !positive(amount) || !Number.isFinite(valueUsd) || valueUsd < 0)
      return {status:'review',reason:'invalid_holding',receipt:data.runId};
    if (mint === USDC) continue;
    const row = groups.get(mint) ?? {mint, amount:0, walletMarkUsd:0};
    row.amount += amount;
    row.walletMarkUsd += valueUsd;
    groups.set(mint,row);
  }
  const ranked = [...groups.values()].sort((a,b)=>b.walletMarkUsd-a.walletMarkUsd);
  const rows = [];
  for (const row of ranked.slice(0,3)) {
    const {mint,amount} = row;
    row.walletMarkUsd = rounded(row.walletMarkUsd);
    rows.push(row);
    if (!data.checks?.some(c=>c.subject === mint && c.field === 'decimals' && c.agree === true)) {
      row.reason = 'unconfirmed_units';
      continue;
    }
    try {
      const result = await run(EXIT_CHECK_ID, {tokenAddress:mint,amount,exitTo:'USDC'});
      if (result.playbook?.id !== EXIT_CHECK_ID || result.subject?.tokenAddress !== mint
          || result.subject.network !== 'solana' || result.subject.amount !== amount || result.subject.exitTo !== 'USDC') {
        row.reason = 'mismatched_quote';
        continue;
      }
      Object.assign(row,readQuote(result),{flags:issues(result),receipt:result.runId,at:result.generatedAt});
    } catch {
      row.reason = 'quote_unavailable';
    }
  }
  return {
    status:'sample', receipt:data.runId, walletFlags:issues(data), asOf:data.generatedAt,
    scope:'Up to three priced token positions. Excludes native SOL, USDC and unpriced balances. Quotes are independent estimates.',
    unpricedAccounts:summary.unpricedCount, otherPricedMints:ranked.length-rows.length,
    quotedWalletMarksUsd:rounded(rows.reduce((n,r)=>n+(r.reason ? 0 : r.walletMarkUsd),0)),
    consideredWalletMarksUsd:rounded(rows.reduce((n,r)=>n+r.walletMarkUsd,0)),
    rows,
  };
}
