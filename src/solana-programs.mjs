import { createHash } from 'node:crypto';
import { encodeBase58 } from './solana-client.mjs';

// Byte-level readers for on-chain Solana programs TracePier reads directly over RPC.
// Every layout below was checked against live mainnet accounts on 2026-12-07
// (see docs/playbooks-research.md). Decoders return null for data that does not fit.

export const PROGRAMS = Object.freeze({
  system: '11111111111111111111111111111111',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  associatedToken: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  computeBudget: 'ComputeBudget111111111111111111111111111111',
  addressLookupTable: 'AddressLookupTab1e1111111111111111111111111',
  splStakePool: 'SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy',
  sanctumMultiStakePool: 'SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn',
  sanctumSingleStakePool: 'SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY',
  kaminoLend: 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD',
  meteoraDammV2: 'cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG',
});
export const STAKE_POOL_PROGRAMS = new Set([PROGRAMS.splStakePool, PROGRAMS.sanctumMultiStakePool, PROGRAMS.sanctumSingleStakePool]);
export const TOKEN_PROGRAMS = new Set([PROGRAMS.token, PROGRAMS.token2022]);
export const WSOL = 'So11111111111111111111111111111111111111112';
export const LAMPORTS_PER_SOL = 1_000_000_000;
// Rent-exempt minimums at the current rent rate (3,480 lamports per byte-year, two years).
export const RENT_EXEMPT_SYSTEM_ACCOUNT = 890_880;
export const RENT_EXEMPT_TOKEN_ACCOUNT = 2_039_280;

// Liquid staking tokens whose stake pool TracePier knows. The pool's own mint is re-checked on every read.
export const KNOWN_STAKE_POOLS = Object.freeze({
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: { symbol: 'JitoSOL', pool: 'Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb' },
  bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1: { symbol: 'bSOL', pool: 'stk9ApL5HeVAwPLr3TLhDXdZS8ptVu7zp6ov8HFDuMi' },
  jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v: { symbol: 'jupSOL', pool: '8VpRhuxa7sUUepdY3kQiTmX9rS5vx4WgaXiAnXq4KCtr' },
});

// Kamino Lend main-market reserves TracePier knows. The reserve's market and mint are re-checked on every read.
export const KAMINO_MAIN_MARKET = '7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF';
export const KNOWN_KAMINO_RESERVES = Object.freeze({
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: 'USDC', reserve: 'D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59' },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: 'USDT', reserve: 'H3t6qZ1JkguCNTi9uzVKqQ7dvt2cum4XiXWom6Gn5e5S' },
  So11111111111111111111111111111111111111112: { symbol: 'SOL', reserve: 'd4A2prbA2whesmvHaL88BH6Ewn5N4bTSU2Ze8P6Bc4Q' },
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: { symbol: 'JitoSOL', reserve: 'EVbyPKrHG6WBfm4dLxLMJpUDY43cCAcHSpV3KYjKsktW' },
});

// Program labels used to describe what a transaction touches. Unknown programs are reported by address.
export const KNOWN_PROGRAMS = Object.freeze({
  [PROGRAMS.system]: 'System Program',
  [PROGRAMS.token]: 'SPL Token',
  [PROGRAMS.token2022]: 'Token-2022',
  [PROGRAMS.associatedToken]: 'Associated Token Account',
  [PROGRAMS.computeBudget]: 'Compute Budget',
  [PROGRAMS.addressLookupTable]: 'Address Lookup Table',
  [PROGRAMS.splStakePool]: 'SPL Stake Pool',
  [PROGRAMS.sanctumMultiStakePool]: 'Sanctum Stake Pool',
  [PROGRAMS.sanctumSingleStakePool]: 'Sanctum Single-Validator Stake Pool',
  [PROGRAMS.kaminoLend]: 'Kamino Lend',
  [PROGRAMS.meteoraDammV2]: 'Meteora DAMM v2',
  Stake11111111111111111111111111111111111111: 'Stake Program',
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'Memo',
  Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo: 'Memo (v1)',
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'Jupiter Aggregator v6',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'Raydium AMM v4',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'Raydium CLMM',
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'Raydium CPMM',
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'Orca Whirlpools',
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'Meteora DLMM',
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: 'Meteora DAMM v1',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'Pump.fun',
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: 'PumpSwap',
});

export const JITO_TIP_ACCOUNTS = new Set([
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5', 'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY', 'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh', 'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL', '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
]);

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_INDEX = new Map([...BASE58_ALPHABET].map((char, index) => [char, BigInt(index)]));

export function decodeBase58(text) {
  if (typeof text !== 'string' || !text.length) return null;
  let value = 0n;
  for (const char of text) {
    const digit = BASE58_INDEX.get(char);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  const bytes = [];
  while (value > 0n) {
    bytes.unshift(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const char of text) {
    if (char !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

export function pubkeyBytes(address) {
  const bytes = decodeBase58(address);
  return bytes?.length === 32 ? bytes : null;
}

// ed25519: an address is "on curve" when it decompresses to a curve point, i.e. it can have a private key.
// Matches curve25519-dalek CompressedEdwardsY::decompress, which Solana uses for PDA checks.
const P = (1n << 255n) - 19n;
const D = (((-121665n * modPow(121666n, P - 2n, P)) % P) + P) % P;

function modPow(base, exponent, modulus) {
  let result = 1n;
  let value = ((base % modulus) + modulus) % modulus;
  let power = exponent;
  while (power > 0n) {
    if (power & 1n) result = (result * value) % modulus;
    value = (value * value) % modulus;
    power >>= 1n;
  }
  return result;
}

export function isOnCurve(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return false;
  let y = 0n;
  for (let index = 31; index >= 0; index -= 1) y = (y << 8n) | BigInt(index === 31 ? bytes[index] & 0x7f : bytes[index]);
  y %= P;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  const uv = (u * v) % P;
  return uv === 0n || modPow(uv, (P - 1n) / 2n, P) === 1n;
}

export function findProgramAddress(seeds, programId) {
  const program = pubkeyBytes(programId);
  if (!program) throw new Error('Invalid program ID.');
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash('sha256');
    for (const seed of seeds) hash.update(seed);
    hash.update(Uint8Array.of(bump)).update(program).update(Buffer.from('ProgramDerivedAddress'));
    const candidate = new Uint8Array(hash.digest());
    if (!isOnCurve(candidate)) return { address: encodeBase58(candidate), bump };
  }
  throw new Error('No program address found.');
}

export function associatedTokenAddress(owner, mint, tokenProgram = PROGRAMS.token) {
  const ownerBytes = pubkeyBytes(owner);
  const mintBytes = pubkeyBytes(mint);
  const programBytes = pubkeyBytes(tokenProgram);
  if (!ownerBytes || !mintBytes || !programBytes) throw new Error('Invalid address.');
  return findProgramAddress([ownerBytes, programBytes, mintBytes], PROGRAMS.associatedToken).address;
}

function view(data) {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function key(data, offset) {
  return encodeBase58(data.subarray(offset, offset + 32));
}

function u64(data, offset) {
  return view(data).getBigUint64(offset, true);
}

function u128(data, offset) {
  return u64(data, offset) + (u64(data, offset + 8) << 64n);
}

function safeNumber(value) {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

// SPL Token / Token-2022 account: the first 165 bytes share one layout.
export function decodeTokenAccount(data) {
  if (!(data instanceof Uint8Array) || data.length < 165) return null;
  const state = data[108];
  if (![1, 2].includes(state)) return null;
  const hasDelegate = view(data).getUint32(72, true) === 1;
  const hasClose = view(data).getUint32(129, true) === 1;
  return {
    mint: key(data, 0),
    owner: key(data, 32),
    amountRaw: u64(data, 64).toString(),
    delegate: hasDelegate ? key(data, 76) : null,
    state: state === 2 ? 'frozen' : 'initialized',
    delegatedAmountRaw: u64(data, 121).toString(),
    closeAuthority: hasClose ? key(data, 133) : null,
  };
}

// SPL Token mint: decimals at byte 44 in both token programs.
export function decodeMintDecimals(data) {
  if (!(data instanceof Uint8Array) || data.length < 82 || data[45] !== 1) return null;
  return data[44];
}

// SPL Stake Pool (and Sanctum forks): AccountType byte 1, then fixed fields to the epoch fee.
export function decodeStakePool(data) {
  if (!(data instanceof Uint8Array) || data.length < 346 || data[0] !== 1) return null;
  const totalLamports = u64(data, 258);
  const poolTokenSupply = u64(data, 266);
  const feeDenominator = u64(data, 330);
  const feeNumerator = u64(data, 338);
  return {
    manager: key(data, 1),
    staker: key(data, 33),
    stakeDepositAuthority: key(data, 65),
    validatorList: key(data, 98),
    reserveStake: key(data, 130),
    poolMint: key(data, 162),
    managerFeeAccount: key(data, 194),
    tokenProgram: key(data, 226),
    totalLamports: totalLamports.toString(),
    poolTokenSupply: poolTokenSupply.toString(),
    lastUpdateEpoch: safeNumber(u64(data, 274)),
    solPerToken: poolTokenSupply > 0n ? Number((totalLamports * 1_000_000_000_000n) / poolTokenSupply) / 1e12 : null,
    epochFeePct: feeDenominator > 0n ? Number((feeNumerator * 1_000_000n) / feeDenominator) / 10_000 : 0,
  };
}

// Kamino Lend Reserve: 8-byte discriminator, version, LastUpdate, market, farms, then ReserveLiquidity.
// Scaled fractions use 60 fractional bits.
export const KAMINO_RESERVE_SIZE = 8624;
export const KAMINO_RESERVE_SLICE = 280;
export function decodeKaminoReserve(data) {
  if (!(data instanceof Uint8Array) || data.length < KAMINO_RESERVE_SLICE) return null;
  const decimals = safeNumber(u64(data, 272));
  if (decimals === null || decimals > 30) return null;
  const available = u64(data, 224);
  const borrowed = u128(data, 232) >> 60n;
  const priceScaled = u128(data, 248);
  const scale = 10 ** decimals;
  const total = available + borrowed;
  const priceSeconds = safeNumber(u64(data, 264));
  return {
    lastUpdateSlot: safeNumber(u64(data, 16)),
    lendingMarket: key(data, 32),
    mint: key(data, 128),
    supplyVault: key(data, 160),
    decimals,
    availableRaw: available.toString(),
    borrowedRaw: borrowed.toString(),
    available: Number(available) / scale,
    borrowed: Number(borrowed) / scale,
    utilizationPct: total > 0n ? Number((borrowed * 1_000_000n) / total) / 10_000 : null,
    marketPriceUsd: Number(priceScaled >> 40n) / 2 ** 20,
    marketPriceUpdatedAt: priceSeconds ? new Date(priceSeconds * 1000).toISOString() : null,
  };
}

// Meteora DAMM v2 Pool: mints after the 160-byte fee struct, liquidity at 360, permanent lock at 552.
export const DAMM_V2_POOL_SIZE = 1112;
export const DAMM_V2_SLICE = 568;
export function decodeDammV2Pool(data) {
  if (!(data instanceof Uint8Array) || data.length < DAMM_V2_SLICE) return null;
  const liquidity = u128(data, 360);
  const locked = u128(data, 552);
  if (locked > liquidity) return null;
  return {
    tokenAMint: key(data, 168),
    tokenBMint: key(data, 200),
    liquidity: liquidity.toString(),
    permanentLockLiquidity: locked.toString(),
    permanentLockPct: liquidity > 0n ? Number((locked * 1_000_000n) / liquidity) / 10_000 : null,
    poolStatus: data[481] === 0 ? 'enabled' : 'disabled',
    fullRange: u128(data, 424) === 4295048016n && u128(data, 440) === 79226673521066979257578248091n,
  };
}

// Address lookup table: 56-byte header, then 32-byte addresses.
export function decodeLookupTable(data) {
  if (!(data instanceof Uint8Array) || data.length < 56 || view(data).getUint32(0, true) !== 1 || (data.length - 56) % 32) return null;
  const addresses = [];
  for (let offset = 56; offset < data.length; offset += 32) addresses.push(key(data, offset));
  return addresses;
}

function readCompactU16(bytes, cursor) {
  let value = 0;
  for (let index = 0; index < 3; index += 1) {
    if (cursor.offset >= bytes.length) throw new Error('truncated');
    const byte = bytes[cursor.offset];
    cursor.offset += 1;
    value |= (byte & 0x7f) << (7 * index);
    if (!(byte & 0x80)) return value;
  }
  throw new Error('bad length');
}

function take(bytes, cursor, length) {
  if (cursor.offset + length > bytes.length) throw new Error('truncated');
  const slice = bytes.subarray(cursor.offset, cursor.offset + length);
  cursor.offset += length;
  return slice;
}

function transactionSignatureRange(bytes) {
  const cursor = { offset: 0 };
  const count = readCompactU16(bytes, cursor);
  const start = cursor.offset;
  const end = start + count * 64;
  if (count < 1 || count > 32 || end >= bytes.length) throw new Error('invalid signatures');
  return { count, start, end };
}

export function hasTransactionSignatures(bytes) {
  try {
    const { start, end } = transactionSignatureRange(bytes);
    return bytes.subarray(start, end).some((byte) => byte !== 0);
  } catch {
    return false;
  }
}

export function unsignedSimulationTransaction(bytes) {
  const { start, end } = transactionSignatureRange(bytes);
  return Buffer.from(bytes).fill(0, start, end).toString('base64');
}

// Parses a serialized legacy or v0 transaction. Returns null when the bytes are not a transaction.
export function parseTransaction(bytes) {
  try {
    const { count: signatureCount, end } = transactionSignatureRange(bytes);
    const cursor = { offset: end };
    let version = 'legacy';
    if (bytes[cursor.offset] & 0x80) {
      const raw = bytes[cursor.offset] & 0x7f;
      if (raw !== 0) return null;
      version = 0;
      cursor.offset += 1;
    }
    const [requiredSignatures, readonlySigned, readonlyUnsigned] = take(bytes, cursor, 3);
    const keyCount = readCompactU16(bytes, cursor);
    if (requiredSignatures < 1 || requiredSignatures !== signatureCount || requiredSignatures > keyCount
      || readonlySigned >= requiredSignatures || readonlyUnsigned > keyCount - requiredSignatures) return null;
    const staticKeys = [];
    for (let index = 0; index < keyCount; index += 1) staticKeys.push(encodeBase58(take(bytes, cursor, 32)));
    take(bytes, cursor, 32);
    const instructionCount = readCompactU16(bytes, cursor);
    if (instructionCount > 64) return null;
    const instructions = [];
    for (let index = 0; index < instructionCount; index += 1) {
      const [programIndex] = take(bytes, cursor, 1);
      const accounts = [...take(bytes, cursor, readCompactU16(bytes, cursor))];
      const data = Uint8Array.from(take(bytes, cursor, readCompactU16(bytes, cursor)));
      instructions.push({ programIndex, accounts, data });
    }
    const lookups = [];
    if (version === 0) {
      const lookupCount = readCompactU16(bytes, cursor);
      if (lookupCount > 32) return null;
      for (let index = 0; index < lookupCount; index += 1) {
        const table = encodeBase58(take(bytes, cursor, 32));
        const writable = [...take(bytes, cursor, readCompactU16(bytes, cursor))];
        const readonly = [...take(bytes, cursor, readCompactU16(bytes, cursor))];
        lookups.push({ table, writable, readonly });
      }
    }
    if (cursor.offset !== bytes.length) return null;
    const writableStatic = staticKeys.map((_, index) => (index < requiredSignatures
      ? index < requiredSignatures - readonlySigned
      : index < keyCount - readonlyUnsigned));
    return {
      version, signatureCount, requiredSignatures, staticKeys, writableStatic,
      signers: staticKeys.slice(0, requiredSignatures), feePayer: staticKeys[0], instructions, lookups,
    };
  } catch {
    return null;
  }
}

// Full account list in message order: static keys, then lookup writable, then lookup readonly.
export function resolveAccountKeys(parsed, tables = new Map()) {
  const keys = parsed.staticKeys.map((address, index) => ({ address, writable: parsed.writableStatic[index], signer: index < parsed.requiredSignatures, source: 'static' }));
  for (const kind of ['writable', 'readonly']) {
    for (const lookup of parsed.lookups) {
      const addresses = tables.get(lookup.table);
      for (const index of lookup[kind]) {
        const address = addresses?.[index] ?? null;
        keys.push({ address, writable: kind === 'writable', signer: false, source: 'lookup', table: lookup.table });
      }
    }
  }
  return keys;
}

function readU64(data, offset) {
  return data.length >= offset + 8 ? u64(data, offset).toString() : null;
}

// Classifies instructions from programs whose effects matter for a signer: transfers, approvals,
// authority changes, account assignment, and compute budget.
export function describeInstruction(programId, data, accounts) {
  if (programId === PROGRAMS.system && data.length >= 4) {
    const tag = view(data).getUint32(0, true);
    if (tag === 2) return { kind: 'sol_transfer', lamports: readU64(data, 4), from: accounts[0], to: accounts[1] };
    if (tag === 1 || tag === 10) return { kind: 'assign', account: accounts[0], owner: data.length >= 36 ? key(data, 4) : null };
    if (tag === 0) return { kind: 'create_account', from: accounts[0], account: accounts[1], lamports: readU64(data, 4), owner: data.length >= 52 ? key(data, 20) : null };
    return { kind: 'system' };
  }
  if (TOKEN_PROGRAMS.has(programId) && data.length >= 1) {
    switch (data[0]) {
      case 3: return { kind: 'token_transfer', amountRaw: readU64(data, 1), source: accounts[0], destination: accounts[1], authority: accounts[2] };
      case 12: return { kind: 'token_transfer', amountRaw: readU64(data, 1), decimals: data[9] ?? null, source: accounts[0], mint: accounts[1], destination: accounts[2], authority: accounts[3] };
      case 4: return { kind: 'approve', amountRaw: readU64(data, 1), account: accounts[0], delegate: accounts[1], owner: accounts[2] };
      case 13: return { kind: 'approve', amountRaw: readU64(data, 1), account: accounts[0], mint: accounts[1], delegate: accounts[2], owner: accounts[3] };
      case 6: return { kind: 'set_authority', account: accounts[0], authorityType: data[1] ?? null, newAuthority: data[2] === 1 && data.length >= 35 ? key(data, 3) : null };
      case 9: return { kind: 'close_account', account: accounts[0], destination: accounts[1], owner: accounts[2] };
      case 5: return { kind: 'revoke', account: accounts[0] };
      default: return { kind: 'token' };
    }
  }
  if (programId === PROGRAMS.computeBudget && data.length >= 1) {
    if (data[0] === 2 && data.length >= 5) return { kind: 'compute_limit', units: view(data).getUint32(1, true) };
    if (data[0] === 3 && data.length >= 9) return { kind: 'compute_price', microLamports: readU64(data, 1) };
    return { kind: 'compute_budget' };
  }
  return { kind: 'program' };
}
