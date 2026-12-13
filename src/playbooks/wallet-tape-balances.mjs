// Reconcile one owner over a whole finalized transaction. A feed may assign
// multiple routed or opposing swap legs to a fee payer that owns only one leg.
import { KNOWN_PROGRAMS, PROGRAMS, WSOL, JITO_TIP_ACCOUNTS, decodeBase58, pubkeyBytes } from '../solana-programs.mjs';
import { USDC, USDT } from './sources.mjs';

export const validKey = (value) => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) && Boolean(pubkeyBytes(value));
export const validSignature = (value) => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value) && decodeBase58(value)?.length === 64;
export const units = (raw, decimals) => raw == null || decimals == null ? null : Number(raw) / 10 ** decimals;
const amountOk = (v) => typeof v === 'string' && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= 18446744073709551615n;
const lamports = (n) => Number.isSafeInteger(n) && n >= 0;
const sol = (v) => units(v,9);
const venueProgram = (programId) => /^(?:Jupiter Aggregator|Raydium |Orca |Meteora |Pump)/.test(KNOWN_PROGRAMS[programId] ?? '');

function assetDeltas(meta, owner, tokenAddress, expectedDecimals, keyCount) {
  const deltas = new Map();
  const inventory = new Map();
  const ownedTokenAccounts = new Set();
  for (const [sign, rows] of [[-1n,meta.preTokenBalances],[1n,meta.postTokenBalances]]) {
    if (!Array.isArray(rows)) return null;
    const used = new Set();
    for (const row of rows) {
      const index = row?.accountIndex;
      if (!Number.isInteger(index) || index < 0 || index >= keyCount || used.has(index)) return null;
      used.add(index);
      if (row.mint === tokenAddress && !row.owner) return null;
      if (row.owner !== owner) continue;
      const { amount, decimals } = row.uiTokenAmount ?? {};
      if (!amountOk(amount) || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
      if (row.mint === tokenAddress) {
        if (expectedDecimals != null && decimals !== expectedDecimals) return null;
        ownedTokenAccounts.add(index);
      }
      const delta = deltas.get(row.mint) ?? { raw:0n, decimals };
      if (delta.decimals !== decimals) return null;
      delta.raw += sign * BigInt(amount);
      deltas.set(row.mint,delta);
      const item = inventory.get(index) ?? {};
      item[sign < 0n ? 'before' : 'after'] = row;
      inventory.set(index, item);
    }
  }
  if (!ownedTokenAccounts.size) return null;
  // SOL locked in all newly opened or closed token accounts is a change in
  // refundable deposits. On wrapped SOL accounts only the reserve is a deposit.
  let deposit = 0n;
  for (const [index, item] of inventory) {
    if (item.before && item.after) continue;
    const before = meta.preBalances[index];
    const after = meta.postBalances[index];
    if (!lamports(before) || !lamports(after)) return null;
    const row = item.before ?? item.after;
    if ((item.before && after !== 0) || (item.after && before !== 0)) return null;
    const reserve = BigInt(item.before ? before : after) - (row.mint === WSOL ? BigInt(row.uiTokenAmount.amount) : 0n);
    if (reserve < 0n) return null;
    deposit += item.before ? -reserve : reserve;
  }
  return { deltas, deposit, ownedTokenAccounts };
}

function tipAmount(instructions, keys, owner) {
  let total = 0n;
  for (const ix of instructions) {
    if (keys[ix?.programIdIndex] !== PROGRAMS.system || keys[ix.accounts?.[0]] !== owner || !JITO_TIP_ACCOUNTS.has(keys[ix.accounts?.[1]])) continue;
    const data = typeof ix.data === 'string' && ix.data.length <= 18 ? decodeBase58(ix.data) : null;
    if (data?.length === 12 && Buffer.from(data).readUInt32LE(0) === 2) total += Buffer.from(data).readBigUInt64LE(4);
  }
  return total;
}

export function walletMovement(tx, { signature, owner, tokenAddress, decimals, slot }) {
  const message = tx?.transaction?.message;
  const meta = tx?.meta;
  if (!message || !meta || tx.transaction.signatures?.[0] !== signature
    || !Number.isSafeInteger(tx.slot) || tx.slot < 0 || (slot != null && slot !== tx.slot)
    || !Array.isArray(message.accountKeys) || !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances)
    || !lamports(meta.fee) || meta.err === undefined) return null;
  const { writable = [], readonly = [] } = meta.loadedAddresses ?? {};
  if (!Array.isArray(writable) || !Array.isArray(readonly)) return null;
  const keys = [...message.accountKeys, ...writable, ...readonly];
  if (keys.length !== meta.preBalances.length || keys.length !== meta.postBalances.length) return null;
  const timestamp = tx.blockTime;
  const at = Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp < 253402300800 ? new Date(timestamp * 1000).toISOString() : null;
  const index = keys.indexOf(owner);
  if (index >= 0 && (!lamports(meta.preBalances[index]) || !lamports(meta.postBalances[index]))) return null;
  const walletDelta = index < 0 ? 0n : BigInt(meta.postBalances[index]) - BigInt(meta.preBalances[index]);
  const fee = index === 0 ? BigInt(meta.fee) : 0n;
  const base = { signature, slot: tx.slot, at, walletAddress: owner, feePayer: index === 0,
    walletChangeLamports: walletDelta.toString(), walletSol: sol(walletDelta), feeLamports: fee.toString(), feeSol: sol(fee) };
  if (meta.err !== null) {
    // Failed transactions often carry no token metadata. Do not count the fee
    // against this mint unless the mint or the owner's token account is present.
    if (index < 0 || !(keys.includes(tokenAddress) || meta.preTokenBalances?.some?.((r) => r?.owner === owner && r.mint === tokenAddress))) return null;
    return { ...base, kind:'failed', tokenChangeRaw:'0', tokenChange:0, tipLamports:'0', accountDepositLamports:'0', stableChanges:[] };
  }
  const balances = assetDeltas(meta, owner, tokenAddress, decimals, keys.length);
  if (!balances) return null;
  const token = balances.deltas.get(tokenAddress);
  if (token.raw === 0n) return null;
  const inner = Array.isArray(meta.innerInstructions) ? meta.innerInstructions.flatMap((row) => Array.isArray(row?.instructions) ? row.instructions : []) : [];
  const all = [...(Array.isArray(message.instructions) ? message.instructions : []), ...inner];
  const tip = tipAmount(all, keys, owner);
  const wrapped = balances.deltas.get(WSOL)?.raw ?? 0n;
  const net = walletDelta + fee + balances.deposit + tip + wrapped;
  const stableChanges = [USDC,USDT].flatMap((mint) => {
    const v = balances.deltas.get(mint);
    return mint === tokenAddress || !v?.raw ? [] : [{ mint, changeRaw: String(v.raw), amount: units(v.raw,v.decimals) }];
  });
  const other = [...balances.deltas].some(([mint,v]) => ![tokenAddress,WSOL,USDC,USDT].includes(mint) && v.raw);
  // An unrelated swap can share a transaction with a token transfer. Require
  // a venue instruction to reference this owner's account for this mint.
  const executedVenue = all.some((ix) => venueProgram(keys[ix?.programIdIndex])
    && Array.isArray(ix.accounts) && ix.accounts.some(i => balances.ownedTokenAccounts.has(i)));
  const paidOrReceived = stableChanges.length === 1 ? BigInt(stableChanges[0].changeRaw) : net;
  const trade = executedVenue && !other && stableChanges.length <= 1 && token.raw * paidOrReceived < 0n;
  const kind = trade ? (token.raw > 0n ? 'buy' : 'sell') : (token.raw > 0n ? 'inflow' : 'outflow');
  return {
    ...base, kind, tokenChangeRaw: String(token.raw), tokenChange: units(token.raw,token.decimals),
    decimals: token.decimals, tipLamports:String(tip), accountDepositLamports: String(balances.deposit),
    wrappedChangeLamports:String(wrapped), adjustedSol: sol(net), stableChanges,
    // The quote value is inferred from the owner's net flows. It may include
    // other costs in the same transaction, so never present it as fill P&L.
    quoteAsset: trade ? (stableChanges[0]?.mint ?? WSOL) : null,
    quoteChangeRaw: trade ? String(paidOrReceived) : null,
  };
}
