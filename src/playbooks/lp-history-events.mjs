// lb_clmm v0.12.0. Decode Anchor inner events only. A string in a transaction
// log or the outer program's name is not evidence that DLMM emitted an event.
import { createHash } from 'node:crypto';
import { encodeBase58 } from '../solana-client.mjs';
import { decodeBase58 } from '../solana-programs.mjs';
import { DLMM_PROGRAM } from './dlmm-state.mjs';

const EVENT_PREFIX = 'e445a52e51cb9a1d';
const EVENT_AUTHORITY = 'D1ZN9Wj1fRSUQfCjhvnu1hqDMT7hzjzBBpi12nVniYD6';
const tag = (name) => createHash('sha256').update(name).digest('hex').slice(0, 16);
const types = new Map([
  ['PositionCreate', 'open', 112], ['PositionClose', 'close', 80],
  ['AddLiquidity', 'add', 132], ['RemoveLiquidity', 'remove', 132],
  ['ClaimFee', 'claim', 128], ['ClaimFee2', 'claim', 132],
  ['ClaimReward', 'reward', 128], ['ClaimReward2', 'reward', 132],
  ['Rebalancing', 'rebalance', 196], ['IncreasePositionLength', 'resize', 115],
  ['DecreasePositionLength', 'resize', 115],
].map(([name, kind, length]) => [tag('event:' + name), { kind, length }]));
const harmless = new Set(['Swap', 'Swap2Evt', 'CompositionFee', 'LbPairCreate',
  'PlaceLimitOrderEvt', 'CancelLimitOrderEvt', 'CloseLimitOrderEvt',
].map((name) => tag('event:' + name)));
const createPosition = new Set(['initialize_position', 'initialize_position2', 'initialize_position_by_operator',
  'initialize_position_pda'].map((name) => tag('global:' + name)));
const strategies = new Map([
  [tag('global:add_liquidity_by_strategy'), 40], [tag('global:add_liquidity_by_strategy2'), 40],
  [tag('global:add_liquidity_by_strategy_one_side'), 32],
]);
const key = (b, n) => encodeBase58(b.subarray(n, n + 32));
const u64 = (b, n) => b.readBigUInt64LE(n).toString();

function decodeEvent(raw, parent) {
  const code = raw.toString('hex', 8, 16);
  if (harmless.has(code)) return null;
  const spec = types.get(code);
  if (!spec || raw.length !== spec.length) return false;
  const kind = spec.kind;
  if (kind === 'close') return { kind, position: key(raw, 16), owner: key(raw, 48) };
  const pool = key(raw, 16);
  const call = parent?.toString('hex', 0, 8);
  if (kind === 'add' || kind === 'remove') {
    // "from" can be an operator. Never use it as proof of position ownership.
    const offset = strategies.get(call);
    const code = offset && parent.length > offset ? parent[offset] : null;
    return {
      kind, pool, actor: key(raw, 48), position: key(raw, 80), x: u64(raw, 112), y: u64(raw, 120),
      activeBin: raw.readInt32LE(128),
      ...(kind === 'add' && { shape: code !== null && code < 9 ? ['spot', 'curve', 'bid-ask'][code % 3] : null }),
    };
  }
  const base = { kind, pool, position: key(raw, 48), owner: key(raw, 80) };
  if (kind === 'open' && createPosition.has(call) && parent.length >= 16) {
    const lowerBin = parent.readInt32LE(8);
    const width = parent.readInt32LE(12);
    if (width > 0 && width <= 10000) return { ...base, lowerBin, upperBin: lowerBin + width - 1 };
  }
  if (kind === 'claim') return { ...base, x: u64(raw, 112), y: u64(raw, 120) };
  if (kind === 'reward') return { ...base, rewardIndex: u64(raw, 112), rewardAmountRaw: u64(raw, 120) };
  if (kind === 'rebalance') return {
    ...base, activeBin: raw.readInt32LE(112),
    withdrawnX: u64(raw, 116), addedX: u64(raw, 124), withdrawnY: u64(raw, 132), addedY: u64(raw, 140),
    feeX: u64(raw, 148), feeY: u64(raw, 156), oldLower: raw.readInt32LE(164), oldUpper: raw.readInt32LE(168),
    lowerBin: raw.readInt32LE(172), upperBin: raw.readInt32LE(176),
    rewardsRaw: [u64(raw, 180), u64(raw, 188)],
  };
  return base;
}

function decodeInstruction(ix, keys) {
  if (keys[ix?.programIdIndex] !== DLMM_PROGRAM || typeof ix?.data !== 'string' || ix.data.length > 1700) return null;
  const raw = decodeBase58(ix.data);
  return raw && raw.length >= 8 ? Buffer.from(raw) : null;
}

// The RPC returns unparsed json, including dynamically loaded v0 keys.
// Preserve outer instruction order and bind every event to the invoking program.
export function historyTransaction(tx, ref) {
  const { meta, transaction, blockTime, slot } = tx ?? {};
  const message = transaction?.message;
  const loaded = meta?.loadedAddresses;
  if (meta?.err !== null || transaction?.signatures?.[0] !== ref.signature || ref.slot !== slot ||
      (ref.blockTime != null && ref.blockTime !== blockTime) ||
      !Number.isSafeInteger(slot) || slot <= 0 || !Number.isSafeInteger(blockTime) || blockTime <= 0 ||
      blockTime > 253402300799 || !Number.isSafeInteger(meta.fee) || meta.fee < 0 ||
      !Array.isArray(message?.accountKeys) || !Array.isArray(message.instructions) ||
      !Array.isArray(meta.innerInstructions) || !Array.isArray(loaded?.writable ?? []) ||
      !Array.isArray(loaded?.readonly ?? [])) return null;
  const keys = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  if (keys.some(k => typeof k !== 'string' || k.length > 44 || k.length < 32)) return null;
  const txInfo = { signature: ref.signature, slot, at: new Date(blockTime * 1000).toISOString() };
  const events = [];
  let uncertain = false;
  const claims = new WeakMap();
  for (const group of meta.innerInstructions) {
    const outer = message.instructions[group?.index];
    if (!outer || !Array.isArray(group.instructions)) return null;
    const parents = [null, decodeInstruction(outer, keys)];
    for (const ix of group.instructions) {
      const depth = ix?.stackHeight ?? 2;
      if (!Number.isSafeInteger(depth) || depth < 2 || depth > 16) return null;
      parents.length = depth;
      const raw = decodeInstruction(ix, keys);
      parents[depth] = raw;
      if (!raw || raw.toString('hex', 0, 8) !== EVENT_PREFIX) continue;
      if (!parents[depth - 1] || keys[ix.accounts?.[0]] !== EVENT_AUTHORITY) {
        uncertain = true;
        continue;
      }
      const decoded = decodeEvent(raw, parents[depth - 1]);
      if (decoded === false) uncertain = true;
      else if (decoded) {
        if (!keys.includes(decoded.position) || (decoded.pool && !keys.includes(decoded.pool))) return null;
        // A single claim_fee2 instruction emits both ClaimFee and ClaimFee2.
        // Deduplicate only within this one invocation. Two separate instructions
        // can legitimately claim the same number of units.
        if (decoded.kind === 'claim' || decoded.kind === 'reward') {
          const key = JSON.stringify(decoded);
          const invocation = parents[depth - 1];
          const recorded = claims.get(invocation) ?? new Map();
          if (recorded.has(key)) {
            if (recorded.get(key) === raw.length) uncertain = true;
            continue;
          }
          recorded.set(key, raw.length);
          claims.set(invocation, recorded);
        }
        events.push({ ...txInfo, ...decoded });
      }
    }
  }
  const deltas = new Map();
  const evidence = new Map();
  for (const [rows, factor] of [[meta.preTokenBalances, -1n], [meta.postTokenBalances, 1n]]) {
    if (!Array.isArray(rows)) continue;
    for (const r of rows) {
      const amount = r?.uiTokenAmount?.amount;
      if (typeof amount !== 'string' || !/^\d{1,20}$/.test(amount) || BigInt(amount) > 18446744073709551615n) continue;
      const key = r.owner + '/' + r.mint;
      evidence.set(key, (evidence.get(key) ?? 0) | (factor < 0n ? 1 : 2));
      deltas.set(key, (deltas.get(key) ?? 0n) + factor * BigInt(amount));
    }
  }
  // A missing balance can look like an empty vault. Require a reading on both
  // sides before using a delta to corroborate a deposit or a withdrawal.
  for (const [key, mask] of evidence) if (mask !== 3) deltas.delete(key);
  return { ...txInfo, events, deltas, payer: keys[0], networkFee: meta.fee, uncertain };
}

