import * as z from 'zod/v4';
import { invalid } from './playbooks/contract.mjs';
import { LP_HISTORY_PLAYBOOKS } from './playbooks/lp-history.mjs';
import { WALLET_TAPE_PLAYBOOKS } from './playbooks/wallet-tape.mjs';
import { validKey } from './playbooks/wallet-tape-balances.mjs';
import { WSOL } from './solana-programs.mjs';

const SESSION = 'pb.solana.lp_session';
const TRADE = 'pb.solana.replay_trade';
const DELAY = 'pb.solana.keep_up';
const definitions = new Map([...LP_HISTORY_PLAYBOOKS, ...WALLET_TAPE_PLAYBOOKS].map(def => [def.id, def]));
const key = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/).refine(validKey, 'Expected a 32-byte Solana address.');
export const INVESTIGATION_SCHEMA = z.strictObject({
  wallets: z.array(key).min(1).max(5).describe('One to five distinct public Solana wallet addresses.'),
  mode: z.enum(['lp','trader']).optional().describe('Default lp for classic Meteora DLMM. Use trader to inspect one mint across wallets.'),
  poolAddress: key.optional().describe('Optional classic DLMM pool filter for lp mode only.'),
  tokenAddress: key.optional().describe('Required in trader mode. Supply a Solana token mint other than wrapped SOL.'),
  limit: z.number().int().min(1).max(8).optional().describe('Newest finalized transaction references per wallet, default 8.'),
  delaySeconds: z.number().int().min(1).max(3600).optional().describe('Time after funding or buying to check for remaining exposure, default 60 seconds.'),
});

// Build a closed, serializable plan. Every child still passes through ordinary
// Playbook authorization, metering and settlement. No provider fan-out here.
export function planInvestigation(input) {
  const parsed = INVESTIGATION_SCHEMA.safeParse(input);
  if (!parsed.success) throw invalid('Check the public wallet addresses, mode, limit (1–8) and delaySeconds (1–3600).');
  const { wallets, mode = 'lp', tokenAddress, poolAddress, limit = 8, delaySeconds = 60 } = parsed.data;
  if (new Set(wallets).size !== wallets.length) throw invalid('Use each wallet only once.');
  if (mode === 'lp' && tokenAddress) throw invalid('Only trader mode accepts tokenAddress.');
  if (mode === 'trader' && (poolAddress || !tokenAddress || tokenAddress === WSOL)) {
    throw invalid('Trader mode needs a tokenAddress other than wrapped SOL. Only lp mode accepts poolAddress.');
  }
  const subject = mode === 'lp' ? (poolAddress ? {poolAddress} : {}) : {tokenAddress};
  const steps = [];
  let maxProviderCalls = 0;
  function add(toolId, args) {
    const definition = definitions.get(toolId);
    definition.prepare(args);
    maxProviderCalls += definition.maxProviderCalls;
    steps.push({ toolId, arguments: args });
  }
  for (const wallet of wallets) {
    // LP Session already computes the fee benchmark from the same vault events.
    // A separate fees_vs_hold run would repeat those reads on a later snapshot.
    if (mode === 'lp') add(SESSION, { wallet, limit, ...(poolAddress && { pool:poolAddress }) });
    else add(TRADE, { walletAddress:wallet, tokenAddress, limit });
    add(DELAY, { mode, walletAddress:wallet, limit, delaySeconds, ...subject });
  }
  return { mode, wallets, limit, delaySeconds, ...subject, steps, maxProviderCalls };
}

const rows = value => Array.isArray(value) ? value : [];
const count = n => Number.isSafeInteger(n) && n >= 0;
const statuses = ['complete','partial','no_data'];
function combined(statuses) {
  return statuses.every(status => status === statuses[0]) ? statuses[0] : 'partial';
}

function readReceipt(step, run, receipts, gaps) {
  const { toolId, arguments: args } = step;
  const label = definitions.get(toolId).name;
  const data = run?.result?.data;
  const receipt = { toolId, runId:null, status:'failed' };
  receipts.push(receipt);
  if (typeof run?.id !== 'string' || !run.id || run.toolId !== toolId || run.billing?.chargedMicros !== 0) {
    gaps.push(label + ' returned no matching free receipt.');
    return null;
  }
  if (run.status === 'failed' || run.status === 'abandoned') {
    receipt.runId = run.id;
    gaps.push(label + ' did not finish successfully.');
    return null;
  }
  if (!['complete','partial'].includes(run.status) || !statuses.includes(data?.status) ||
      data.playbook?.id !== toolId || !data.summary || data.subject?.network !== 'solana' ||
      Object.entries(args).some(([field, value]) => data.subject?.[field] !== value)) {
    gaps.push(label + ' could not be matched to this wallet and question.');
    return null;
  }
  receipt.runId = run.id;
  receipt.status = data.status;
  receipt.asOf = data.generatedAt;
  if (data.status === 'no_data') {
    gaps.push(label + ' found no matching activity in the sample.');
    return null;
  }
  if (data.status === 'partial') gaps.push(label + ' has incomplete evidence.');
  if (rows(data.checks).some(check => check.agree === false)) gaps.push(label + ' has conflicting source checks.');
  return data.summary;
}

function benchmark(comparison) {
  const fields = ['holdUsd','claimedFeesUsd','inventoryDriftUsd','networkFeesUsd','vsHoldUsd','vsHoldPct'];
  if (comparison?.comparable !== true || !fields.every(k => Number.isFinite(comparison[k]))) return null;
  return Object.fromEntries(fields.map(k => [k, comparison[k]]));
}

// Group opening choices within a pool. A matching bin count across pools
// can represent a very different price span. Unverified histories never vote.
function openingPatterns(positions) {
  const groups = new Map();
  for (const p of positions) {
    if (!p.completeHistory || !p.vaultsReconciled || !p.pool || !p.shape || !p.fundingSide ||
        !Number.isInteger(p.lowerBin) || !Number.isInteger(p.upperBin) || p.upperBin < p.lowerBin) continue;
    const bins = p.upperBin - p.lowerBin + 1;
    const key = [p.pool,p.shape,p.fundingSide,bins].join('/');
    const group = groups.get(key) ?? {
      pool:p.pool, shape:p.shape, fundingSide:p.fundingSide, bins, openings:0, laterChanges:0,
    };
    group.openings++;
    if (p.shapeChanged) group.laterChanges++;
    groups.set(key,group);
  }
  return [...groups.values()].sort((a,b) => b.openings - a.openings);
}

function lpSummary(s, wallet, poolAddress, gaps) {
  const positions = rows(s.positions);
  if (positions.some(p => p?.owner !== wallet || (poolAddress && p.pool !== poolAddress))) {
    gaps.push('The position history does not match the requested owner or pool.');
    return null;
  }
  const comparison = !s.truncated && positions.length > 0 && positions.every(p => p.completeHistory && p.vaultsReconciled)
    ? benchmark(s.comparison) : null;
  if (!comparison) {
    gaps.push('The full hold comparison is unavailable.', ...rows(s.comparison?.reasons));
  }
  const session = {
    inspected:s.inspected, failedTransactions:s.failedTransactions, truncated:s.truncated,
    positionsObserved:positions.length, quickReopens:rows(s.resets).length,
    openingPatterns:openingPatterns(positions),
    positions:positions.map(p => ({
      position:p.position, pool:p.pool, fundedAt:p.fundedAt, closedAt:p.closedAt,
      shape:p.shape, fundingSide:p.fundingSide, lowerBin:p.lowerBin, upperBin:p.upperBin, shapeChanged:p.shapeChanged,
      completeHistory:p.completeHistory, vaultsReconciled:p.vaultsReconciled,
    })),
  };
  // Keep isolated closed positions separate. Their baskets can reuse capital.
  const standalone = rows(s.positionComparisons).flatMap(row => {
    const priced = benchmark(row.comparison);
    return priced && positions.some(p => p.position === row.position && p.completeHistory && p.vaultsReconciled)
      ? [{position:row.position, ...priced}] : [];
  });
  return { session, comparison, ...(standalone.length && { standalone }) };
}

function tradeSummary(s, wallet, gaps) {
  const trades = rows(s.trades);
  if (trades.some(t => t?.walletAddress !== wallet)) {
    gaps.push('The sampled trades do not match this wallet.');
    return null;
  }
  const owner = rows(s.owners).find(o => o.walletAddress === wallet);
  if (owner?.remainingRaw == null) gaps.push('Current token holdings are unknown.');
  if (s.sample?.bounded) gaps.push('Earlier transactions fall outside the sampled window.');
  if (s.sample?.failedReads) gaps.push('Some transaction reads failed.');
  if (trades.some(t => ['inflow','outflow'].includes(t.kind))) gaps.push('Unmatched transfers may affect the observed flows.');
  const accounting = s.accounting;
  const occurrences = kind => trades.filter(t => t.kind === kind).length;
  return {
    inspected:s.sample?.checked, buys:occurrences('buy'), sells:occurrences('sell'), failedAttempts:occurrences('failed'),
    boughtRaw:owner?.boughtRaw ?? null, soldRaw:owner?.soldRaw ?? null, remainingRaw:owner?.remainingRaw ?? null,
    decimals:s.decimals, walletChangeSol:accounting?.walletSol ?? null, networkFeesSol:accounting?.networkFeesSol ?? null,
    knownTipsSol:accounting?.knownTipsSol ?? null, stableChanges:accounting?.stableChanges ?? null,
  };
}

function changedTradeSample(wallet, replay, timing) {
  const before = rows(replay.owners).find(o => o.walletAddress === wallet);
  const after = rows(timing.owners).find(o => o.walletAddress === wallet);
  if (!before || !after) return true;
  return ['checked','matched','failedReads','bounded'].some(k => replay.sample?.[k] !== timing.sample?.[k]) ||
    ['sampledTransactions','boughtRaw','soldRaw','transfers','netRaw','remainingRaw'].some(k => before[k] !== after[k]);
}

function timingSummary(plan, wallet, replay, timing, gaps) {
  const entries = rows(timing.entries);
  const row = rows(timing.delays).find(item => item.seconds === plan.delaySeconds);
  const lp = plan.mode === 'lp';
  if (!entries.length) {
    gaps.push('No entry could be timed.');
    return null;
  }
  if (!row || ![row.stillOpen, row.closed, row.unknown].every(count) ||
      row.stillOpen + row.closed + row.unknown !== entries.length ||
      entries.some(e => e?.owner !== wallet || (plan.poolAddress && e.pool !== plan.poolAddress))) {
    gaps.push('The delay sample could not be matched to this request.');
    return null;
  }
  // Two separate signed runs may straddle a new transaction. Never attribute
  // timing observed on a different history to the replayed sample.
  if (replay) {
    const sampled = lp ? rows(replay.positions) : rows(replay.trades).filter(t => t.kind === 'buy');
    const identity = e => lp ? [e.position,e.pool,e.fundedAt,e.closedAt,e.lowerBin,e.upperBin,e.fundingSide].join('/') : e.signature;
    // A new sale may leave all buy signatures in place. Check the matched
    // transaction counts and owner balances before joining the two snapshots.
    const changedTrade = !lp && changedTradeSample(wallet, replay, timing);
    if (changedTrade || sampled.length !== entries.length || sampled.some((item, i) => identity(item) !== identity(entries[i]))) {
      gaps.push('Activity changed between the replay and delay checks. Repeat the investigation for a matching sample.');
      return null;
    }
  }
  if (row.unknown) gaps.push('Some entries could not be timed.');
  return { seconds:row.seconds, stillOpen:row.stillOpen, closed:row.closed, unknown:row.unknown };
}

export function summarizeInvestigation(plan, runs) {
  const lp = plan.mode === 'lp';
  const wallets = plan.wallets.map((wallet, i) => {
    const gaps = [], receipts = [];
    const replay = readReceipt(plan.steps[2*i], runs[2*i], receipts, gaps);
    const check = readReceipt(plan.steps[2*i+1], runs[2*i+1], receipts, gaps);
    const evidence = replay && (lp ? lpSummary(replay, wallet, plan.poolAddress, gaps) : { trade:tradeSummary(replay, wallet, gaps) });
    const timing = check && timingSummary(plan, wallet, evidence && replay, check, gaps);
    const state = combined(receipts.map(r => r.status));
    const status = state === 'complete' && gaps.length ? 'partial' : state;
    return { wallet, status, receipts, ...evidence, timing, gaps:[...new Set(gaps)] };
  });
  return {
    status:combined(wallets.map(w => w.status)), mode:plan.mode,
    ...(plan.poolAddress && {poolAddress:plan.poolAddress}), ...(plan.tokenAddress && {tokenAddress:plan.tokenAddress}),
    limit:plan.limit, delaySeconds:plan.delaySeconds, wallets,
    notes:[
      'Each check samples up to ' + plan.limit + ' recent finalized transaction references per wallet. Windows can cover different periods.',
      ...(lp ? [
        'Classic Meteora DLMM. Hold comparisons use current marks after observed network fees. Tips, failed attempts and external swaps are excluded.',
        'Timing starts at funding. An open position can be out of range. A quick reopen is a possible reset within 120 seconds.',
        ...(wallets.some(w => w.standalone) ? ['Standalone positions can reuse the same capital. Do not sum their returns.'] : []),
      ] : [
        'Wallet SOL changes already include fees. Check stablecoin flows separately. Cash flow alone cannot establish realized profit.',
        'Timing starts at each observed buy. A closing observation requires offsetting sales in the sample.',
      ]),
      'An open observation does not establish that a copied entry would fill or make money.',
      'Market data powered by CoinGecko API.',
    ],
  };
}
