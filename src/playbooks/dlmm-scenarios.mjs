// Static conditional inventories, never fills. Normalize every bin to units of
// the non-SOL token and SOL before valuing it, including WSOL-on-X pools.
import { round } from './contract.mjs';
import { inventory } from './dlmm-state.mjs';

export const sol = value => round(value, 10);
const units = value => Number(value.toPrecision(11));
const price = (pair, id) => pair.spot * pair.ratio ** (pair.sign * (id - pair.activeId));

function sumRows(rows) {
  return rows.reduce((sum, row) => ({
    token: sum.token + row.token, sol: sum.sol + row.sol,
  }), { token: 0, sol: 0 });
}

// Each crossed bin conserves x*P_bin + y. An untouched bin keeps its
// inventory. At the initial active bin, use the observed split.
function at(rows, p) {
  return sumRows(rows.map(row => {
    if (p < row.price) return { token: row.token + row.sol / row.price, sol: 0 };
    if (p > row.price) return { token: 0, sol: row.sol + row.token * row.price };
    return row;
  }));
}

function rangeRows(pair, first, last, capital, shape, active) {
  const weights = [];
  const mid = (last + first) / 2;
  for (let id = first; id <= last; id++) {
    const d = Math.abs(id - mid) / Math.max(1, last - mid);
    const weight = shape === 'Curve' ? 1 - 0.9 * d : shape === 'Bid-Ask' ? 0.1 + 0.9 * d : 1;
    weights.push({ id, weight });
  }
  const total = weights.reduce((s, { weight }) => s + weight, 0);
  return weights.map(({ id, weight }) => {
    const p = price(pair, id);
    const frac = p < pair.spot ? 0 : p > pair.spot ? 1 : active.token * p / (active.sol + active.token * p);
    const value = capital * weight / total;
    return { id, price: p, token: value * frac / pair.spot, sol: value * (1 - frac) };
  });
}

function positionRows(pair, position, bins) {
  const rows = [];
  for (const [i, shares] of position.shares.entries()) {
    if (!shares) continue;
    const id = position.lowerBin + i;
    const amount = inventory(pair, bins.get(id), shares);
    if (!amount) return null;
    rows.push({ ...amount, id, price: price(pair, id) });
  }
  return rows.length ? rows : null;
}

export function modelScenarios(pair, bins, input, position = null) {
  const active = inventory(pair, bins.get(pair.activeId));
  if (!active || !(active.sol + active.token > 0)) return null;
  const { movePct, widthPct, costBps } = input;
  const spot = pair.spot;
  const cost = costBps / 10000;
  const down = spot * (1 - movePct / 100);
  const up = spot * (1 + movePct / 100);
  if (Math.min(price(pair, pair.minBin), price(pair, pair.maxBin)) > down ||
      Math.max(price(pair, pair.minBin), price(pair, pair.maxBin)) < up) return null;
  const id = pair.activeId;
  const requested = Math.max(1, Math.ceil(Math.log1p(widthPct / 100) / Math.log(pair.ratio)));
  // Widths use percentage moves across pools. Restrict simulations to one
  // 70-bin position and always report the effective width after rounding.
  const half = Math.min(34, requested, id - pair.minBin, pair.maxBin - id);
  if (half < 1) return null;
  const capital = input.capitalSol;
  // Fund the target split out of existing capital, paying the swap cost from
  // the amount exchanged. A buy delivers (1-cost) of its SOL value in tokens.
  // A sale delivers (1-cost) of its marked token value in SOL. Solve for the
  // smaller funded allocation before projecting any future price movement.
  function fund(target, available, tokenValue = 0) {
    const desired = sumRows(target).token * spot;
    const delta = desired - tokenValue;
    const buy = delta > 0;
    const scale = buy
      ? (available * (1 - cost) + cost * tokenValue) / (available * (1 - cost) + cost * desired)
      : (available - cost * tokenValue) / (available - cost * desired);
    const swapSol = Math.abs(desired * scale - tokenValue) / (buy ? 1 - cost : 1);
    const rows = target.map(row => ({ ...row, token: row.token * scale, sol: row.sol * scale }));
    return { rows, swapSol: sol(swapSol), swapDirection: sol(swapSol) === 0 ? 'none' : buy ? 'buy' : 'sell' };
  }
  const analyze = (shape, lowerBin, upperBin, target) => {
    const { rows, swapSol } = fund(target, capital);
    const initial = sumRows(rows);
    const low = at(rows, 0);
    const high = at(rows, Infinity);
    return {
      shape, lowerBin, upperBin,
      widthPct: round(100 * (pair.ratio ** (upperBin - lowerBin) - 1), 4),
      priceLowSol: units(Math.min(price(pair, lowerBin), price(pair, upperBin))),
      priceHighSol: units(Math.max(price(pair, lowerBin), price(pair, upperBin))),
      token: units(initial.token), sol: sol(initial.sol), swapSol,
      belowRangeToken: units(low.token), aboveRangeSol: sol(high.sol),
      active: lowerBin <= id && id <= upperBin,
      activeWeightPct: round(rows.filter(r => r.id === id).reduce((s, r) => s + r.token * spot + r.sol, 0) * 100 / (initial.sol + initial.token * spot), 3),
      ...outcomes(p => at(rows, p)),
    };
  };
  function outcomes(project) {
    const value = p => {
      const v = project(p);
      return sol(v.sol + v.token * p * (1 - cost));
    };
    return { downSol: value(down), flatSol: value(spot), upSol: value(up) };
  }
  const centered = (shape, halfWidth, budget) => rangeRows(pair, id - halfWidth, id + halfWidth, budget, shape, active);
  const result = {
    movePct, costBps, downPriceSol: units(down), upPriceSol: units(up),
    requestedHalfWidthPct: widthPct, effectiveHalfWidthBins: half, widthCapped: half < requested,
    capitalSol: capital,
  };
  if (input.lowerBin !== undefined || position) {
    const lo = position?.lowerBin ?? input.lowerBin;
    const hi = position?.upperBin ?? input.upperBin;
    if (lo < pair.minBin || hi > pair.maxBin || position?.lockReleasePoint > 0n) return null;
    const rows = position ? positionRows(pair, position, bins) : rangeRows(pair, lo, hi, capital, 'Spot', active);
    if (!rows) return null;
    const current = sumRows(rows);
    const total = current.sol + current.token * spot;
    if (!(total > 0)) return null;
    const recentered = fund(centered('Spot', half, total), total, current.token * spot);
    const waiting = { action: 'Wait', swapSol: 0, ...outcomes(p => at(rows, p)) };
    const reset = { action: 'Recenter', swapSol: recentered.swapSol, swapDirection: recentered.swapDirection,
      lowerBin: id - half, upperBin: id + half, ...outcomes(p => at(recentered.rows, p)) };
    const exit = sol(current.sol + current.token * spot * (1 - cost));
    const withdraw = { action: 'Withdraw to SOL', swapSol: sol(current.token * spot), downSol: exit, flatSol: exit, upSol: exit };
    const nearest = Math.min(hi, Math.max(lo, id));
    return {
      ...result, capitalSol: sol(total), lowerBin: lo, upperBin: hi, currentSol: sol(current.sol), currentToken: units(current.token),
      ...(position && { currentTokenRaw: String(rows.reduce((sum, r) => sum + r.tokenRaw, 0n)) }),
      inventoryBasis: position ? 'position_shares' : 'hypothetical_uniform_value',
      inRange: lo <= id && id <= hi, hasActiveShare: rows.some(row => row.id === id),
      reentryBins: Math.abs(nearest - id), reentryMovePct: round(100 * (price(pair, nearest) / spot - 1), 4),
      options: [waiting, reset, withdraw],
      resetFeesToMatchWaitSol: breakEven(reset, waiting),
    };
  }
  const spotHold = { action: 'Buy spot', swapSol: capital, ...outcomes(() => ({ sol: 0, token: capital * (1 - cost) / spot })) };
  const stay = { action: 'Keep SOL', swapSol: 0, downSol: capital, flatSol: capital, upSol: capital };
  const ranges = [];
  for (const shape of ['Spot', 'Curve', 'Bid-Ask']) {
    ranges.push(analyze(shape, id - half, id + half, centered(shape, half, capital)));
  }
  const narrow = Math.max(1, Math.floor(half / 2));
  const wide = Math.min(34, half * 2, id - pair.minBin, pair.maxBin - id);
  for (const width of new Set([narrow, wide])) {
    if (width !== half) ranges.push(analyze(width < half ? 'Narrow' : 'Wide', id - width, id + width, centered('Spot', width, capital)));
  }
  const offset = id - pair.sign * Math.min(2 * half + 1, pair.sign === 1 ? id - pair.minBin : pair.maxBin - id);
  const first = Math.min(offset, id - pair.sign);
  const last = Math.max(offset, id - pair.sign);
  ranges.push(analyze('SOL only', first, last, rangeRows(pair, first, last, capital, 'Spot', active)));
  const lp = { ...ranges[0], action: 'LP · Spot' };
  return { ...result, ranges, options: [stay, spotHold, lp],
    lpFeesToMatchSpotSol: breakEven(lp, spotHold), lpFeesToMatchSol: breakEven(lp, stay) };
}

function breakEven(strategy, benchmark) {
  return Object.fromEntries(['downSol', 'flatSol', 'upSol'].map(k => [k, sol(Math.max(0, benchmark[k] - strategy[k]))]));
}
