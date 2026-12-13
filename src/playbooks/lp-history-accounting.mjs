// All inventory calculations stay in atoms. A second deposit funded by
// a previous withdrawal adds only the uncovered units to the hold basket.
import { WSOL } from '../solana-programs.mjs';
import { round } from './contract.mjs';

const side = (x, y) => BigInt(x) && BigInt(y) ? 'both' : BigInt(x) ? 'X' : BigInt(y) ? 'Y' : null;
const unique = (xs) => [...new Set(xs)];
// Some positions use rebalance_liquidity for their very first deposit.
// Only single-direction events with no in-event fees/rewards have a
// straightforward cash direction. Leave the rest out of the benchmark.
function cashEvent(e) {
  if (e.kind !== 'rebalance') return e;
  const adds = side(e.addedX, e.addedY);
  const removes = side(e.withdrawnX, e.withdrawnY);
  if ((adds && removes) || (!adds && !removes) || side(e.feeX, e.feeY) || e.rewardsRaw.some(v => BigInt(v))) return e;
  return adds ? { ...e, kind: 'add', x: e.addedX, y: e.addedY } :
    { ...e, kind: 'remove', x: e.withdrawnX, y: e.withdrawnY };
}

function vaultsReconcile(tx, byPool) {
  const expected = new Map();
  for (const e of tx.events.map(cashEvent)) {
    if (!['add', 'remove', 'claim'].includes(e.kind)) continue;
    const pair = byPool.get(e.pool);
    if (!pair) return false;
    for (const [mint, amount] of [[pair.mintX, e.x], [pair.mintY, e.y]]) {
      const key = e.pool + '/' + mint;
      const change = e.kind === 'add' ? BigInt(amount) : -BigInt(amount);
      expected.set(key, (expected.get(key) ?? 0n) + change);
    }
  }
  return [...expected].every(([key, delta]) => tx.deltas.get(key) === delta);
}

export function assemblePositions(txs, { wallet, pool, position }) {
  const events = txs.flatMap(tx => tx.events);
  const included = [];
  let unattributed = 0;
  for (const address of unique(events.map(e => e.position))) {
    if (position && position !== address) continue;
    const history = events.filter(e => e.position === address);
    const pools = unique(history.map(e => e.pool).filter(Boolean));
    if (pool && !pools.includes(pool)) continue;
    const owners = unique(history.map(e => e.owner).filter(Boolean));
    if (owners.length !== 1 || owners[0] !== wallet || pools.length !== 1) {
      if (owners.includes(wallet) || history.some(e => e.actor === wallet)) unattributed++;
      continue;
    }
    const open = history.find(e => e.kind === 'open');
    const close = history.find(e => e.kind === 'close');
    const flows = history.map(cashEvent);
    const deposit = flows.find(e => e.kind === 'add');
    const withdrawals = flows.filter(e => e.kind === 'remove');
    const last = withdrawals.at(-1);
    const shapeChanged = history.some(e => e.kind === 'resize' ||
      (e.kind === 'rebalance' && (e.signature !== deposit?.signature || e.oldLower !== e.lowerBin ||
        e.oldUpper !== e.upperBin || e.lowerBin !== open?.lowerBin || e.upperBin !== open?.upperBin)));
    const totals = (kind, token) => flows.filter(e => e.kind === kind).reduce((n, e) => n + BigInt(e[token]), 0n).toString();
    included.push({
      position: address, pool: pools[0], owner: wallet, openedAt: open?.at ?? null, closedAt: close?.at ?? null,
      fundedAt: deposit?.at ?? null, fundingSignature: deposit?.signature ?? null,
      lowerBin: open?.lowerBin ?? null, upperBin: open?.upperBin ?? null, activeBinAtDeposit: deposit?.activeBin ?? null,
      fundingSide: deposit ? side(deposit.x, deposit.y) : null, withdrawalSide: last ? side(last.x, last.y) : null,
      shape: deposit?.shape ?? null, shapeChanged,
      vaultsReconciled: false,
      rebalanceCount: history.filter(e => e.kind === 'rebalance').length,
      depositsRaw: [totals('add', 'x'), totals('add', 'y')],
      withdrawalsRaw: [totals('remove', 'x'), totals('remove', 'y')],
      claimedRaw: [totals('claim', 'x'), totals('claim', 'y')],
      completeHistory: false,
    });
  }
  const positions = included.slice(-12);
  const byAddress = new Map(positions.map(p => [p.position, p]));
  return {
    positions, unattributed: unattributed + included.length - positions.length,
    events: events.filter(e => byAddress.has(e.position)).map(e => ({ ...e, pool: byAddress.get(e.position).pool })),
  };
}

export function matchesIndex(index, events) {
  if (!index || events[0]?.kind !== 'open' || events.at(-1)?.kind !== 'close' ||
      events.filter(e => e.kind === 'open').length !== 1 ||
      events.filter(e => e.kind === 'close').length !== 1) return false;
  const observed = [...new Map(events.map(e => [e.signature, e])).values()];
  const successful = index.filter(e => e.err === null).reverse();
  return observed.length === successful.length && observed.every((e, i) => {
    const row = successful[i];
    return row.signature === e.signature && row.slot === e.slot &&
      (row.blockTime == null || row.blockTime * 1000 === Date.parse(e.at)) &&
      (i === 0 || (observed[i - 1].slot <= e.slot && observed[i - 1].at <= e.at));
  });
}

export function findResets(positions) {
  const resets = [];
  const matched = new Set();
  for (const [i, next] of positions.entries()) {
    if (!next.openedAt) continue;
    // Require a later observation. Two opens in the same second or overlapping
    // ranges do not imply the first position funded the second.
    const candidates = positions.slice(0, i).filter(old => old.pool === next.pool &&
      old.closedAt && old.closedAt < next.openedAt && !matched.has(old.position) &&
      Date.parse(next.openedAt) - Date.parse(old.closedAt) <= 120000);
    if (candidates.length !== 1) continue;
    const old = candidates[0];
    matched.add(old.position);
    const knownRange = !old.shapeChanged && old.lowerBin !== null && next.lowerBin !== null;
    const change = !knownRange ? 'unknown' :
      old.upperBin - old.lowerBin !== next.upperBin - next.lowerBin ? 'resized' :
        old.lowerBin === next.lowerBin ? 'same range' : 'shifted';
    resets.push({
      pool: old.pool, closedPosition: old.position, nextPosition: next.position, change,
      seconds: (Date.parse(next.openedAt) - Date.parse(old.closedAt)) / 1000,
      previousWithdrawal: old.withdrawalSide, nextDeposit: next.fundingSide,
      shapeRetained: old.shape && next.shape && !old.shapeChanged ? old.shape === next.shape : null,
    });
  }
  return resets;
}

function portfolio(events, byPool) {
  const basket = new Map();
  for (const event of events) {
    if (!['add', 'remove', 'claim'].includes(event.kind)) continue;
    const { mintX, mintY } = byPool.get(event.pool);
    for (const [mint, n] of [[mintX, BigInt(event.x)], [mintY, BigInt(event.y)]]) {
      if (!n) continue;
      const b = basket.get(mint) ?? { principal: 0n, held: 0n, fees: 0n };
      if (event.kind === 'add') {
        // Match previously returned units first. Fees can be redeposited.
        const needed = n - b.held;
        if (needed > 0n) b.principal += needed;
        b.held = needed > 0n ? 0n : -needed;
      } else {
        b.held += n;
        if (event.kind === 'claim') b.fees += n;
      }
      basket.set(mint, b);
    }
  }
  return basket;
}

export function compareHold({ txs, positions, events, byPool, marks, gaps }) {
  const reasons = [...gaps];
  const byKey = new Map(positions.map(p => [p.position, p]));
  const related = txs.filter(t => t.events.some(e => byKey.has(e.position)));
  const no = (test, s) => { if (test) reasons.push(s); };
  no(!positions.length, 'No attributable DLMM position');
  no(positions.some(p => !p.completeHistory), 'Incomplete open-to-close history');
  const flows = events.map(cashEvent);
  no(flows.some(e => ['rebalance', 'resize'].includes(e.kind)), 'Complex rebalances or size changes need a full inventory reconstruction');
  const unbalanced = related.filter(t => !vaultsReconcile(t, byPool));
  for (const p of positions) p.vaultsReconciled = !unbalanced.some(t => t.events.some(e => e.position === p.position));
  no(unbalanced.length, 'Pool token balance changes do not reconcile with emitted events');
  no(positions.some(p => !p.fundingSide || !p.withdrawalSide), 'Missing funded deposit or removal');
  no(events.some(e => e.actor && e.actor !== byKey.get(e.position).owner), 'Operator cash flows');
  no(events.some(e => e.kind === 'reward' && BigInt(e.rewardAmountRaw)), 'Unpriced rewards');
  no(related.some(t => t.uncertain || t.events.some(e => !byKey.has(e.position))), 'Shared or unsupported transaction');
  no(positions.some(p => !byPool.has(p.pool)), 'Unknown pool assets');
  no(related.some(t => t.payer !== positions[0]?.owner), 'External fee payer');
  const missing = {
    comparable: false, reasons: unique(reasons), holdUsd: null, markedProceedsUsd: null, claimedFeesUsd: null,
    inventoryDriftUsd: null, networkFeesUsd: null, vsHoldUsd: null, vsHoldPct: null, vsSolUsd: null,
  };
  if (reasons.length) return missing;
  const basket = portfolio(flows, byPool);
  const sol = marks.get(WSOL);
  if (!sol || [...basket.keys()].some(mint => !marks.has(mint))) {
    return { ...missing, reasons: ['Missing or conflicting prices or mint data'] };
  }
  const network = related.reduce((sum, t) => sum + BigInt(t.networkFee), 0n);
  const usd = (mint, atoms) => Number(atoms) / 10 ** marks.get(mint).decimals * marks.get(mint).priceUsd;
  const fee = usd(WSOL, network);
  const value = (pick) => [...basket.entries()].reduce((v, [mint, b]) => v + usd(mint, pick(b)), 0);
  const hold = value(b => b.principal);
  const gross = value(b => b.held);
  const feeIncome = value(b => b.fees);
  const drift = value(b => b.held - b.fees - b.principal);
  const delta = value(b => b.held - b.principal) - fee;
  // Check the sign across both provider marks per asset. Even a tiny quote
  // difference can be material when fees and inventory drift nearly offset.
  const flowsByMint = new Map([...basket].map(([m, b]) => [m, b.held - b.principal]));
  flowsByMint.set(WSOL, (flowsByMint.get(WSOL) ?? 0n) - network);
  const bounds = [...flowsByMint.entries()].map(([m, n]) => {
    const mark = marks.get(m);
    return [usd(m, n), Number(n) / 10 ** mark.decimals * mark.jupiterUsd];
  });
  const lower = bounds.reduce((total, pair) => total + Math.min(...pair), 0);
  const upper = bounds.reduce((total, pair) => total + Math.max(...pair), 0);
  if (!(hold > 0) || ![hold, gross, feeIncome, drift, delta, lower, upper, delta / hold * 100].every(Number.isFinite)) {
    return { ...missing, reasons: ['Invalid benchmark value'] };
  }
  if (Math.sign(lower) !== Math.sign(upper)) {
    return { ...missing, reasons: ['Price differences could reverse the outcome'],
      sensitivityUsd: [round(lower, 8), round(upper, 8)] };
  }
  return {
    sensitivityUsd: [round(lower, 8), round(upper, 8)],
    comparable: true, reasons: [], basis: 'current marks, after observed network fees',
    holdUsd: round(hold, 8), markedProceedsUsd: round(gross, 8), claimedFeesUsd: round(feeIncome, 8),
    inventoryDriftUsd: round(drift, 8), networkFeesUsd: round(fee, 8), networkFeeLamports: network.toString(),
    vsHoldUsd: round(delta, 8), vsHoldPct: round(delta / hold * 100, 5),
    vsSolUsd: [...basket].some(([m, b]) => m !== WSOL && b.principal) ? null : round(delta, 8),
    inventory: [...basket].map(([mint, b]) => ({
      mint, ...marks.get(mint), contributionRaw: b.principal.toString(), proceedsRaw: b.held.toString(), feesRaw: b.fees.toString(),
    })),
  };
}

