// Classic Meteora DLMM, lb_clmm 0.12.0 IDL. All offsets include the eight
// Anchor discriminator bytes. Reads only known keys and derived BinArray PDAs.
import { encodeBase58 } from '../solana-client.mjs';
import { decodeMintDecimals, findProgramAddress, pubkeyBytes, TOKEN_PROGRAMS, WSOL } from '../solana-programs.mjs';

export const DLMM_PROGRAM = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
const PAIR = [33, 11, 49, 98, 181, 101, 177, 13];
const BINS = [92, 142, 92, 220, 5, 148, 70, 181];
const POSITION = [117, 176, 212, 199, 245, 180, 133, 182];
const key = (b, start) => encodeBase58(b.subarray(start, start + 32));
const u128 = (b, start) => b.readBigUInt64LE(start) + (b.readBigUInt64LE(start + 8) << 64n);

function bytes(account, discriminator, length) {
  if (!account?.exists || account.executable !== false || account.owner !== DLMM_PROGRAM ||
    !(account.data instanceof Uint8Array) || account.data.length < length ||
    !discriminator.every((v, i) => account.data[i] === v)) return null;
  return Buffer.from(account.data.buffer, account.data.byteOffset, account.data.byteLength);
}

export function decodeDlmmPair(account) {
  const b = bytes(account, PAIR, 152);
  if (!b) return null;
  const mintX = key(b, 88);
  const mintY = key(b, 120);
  const activeId = b.readInt32LE(76);
  const binStep = b.readUInt16LE(80);
  const minBin = b.readInt32LE(24);
  const maxBin = b.readInt32LE(28);
  const protocolShareBps = b.readUInt16LE(32);
  const power = b[34];
  if (!binStep || binStep > 10000 || mintX === mintY || power > 9 || protocolShareBps > 10000 ||
    minBin > activeId || activeId > maxBin || minBin >= maxBin || b[82] > 1) return null;

  // Fee precision is 10^9, capped at 10%. The stored volatility is a
  // snapshot. It changes as bins are crossed and cannot price past swaps.
  const base = BigInt(b.readUInt16LE(8) * binStep * 10) * 10n ** BigInt(power);
  const variable = (BigInt(b.readUInt32LE(16)) * (BigInt(b.readUInt32LE(40)) * BigInt(binStep)) ** 2n
      + 99_999_999_999n) / 100_000_000_000n;
  if (base > 100_000_000n) return null;
  return {
    poolAddress: account.address, mintX, mintY, activeId, binStep, minBin, maxBin,
    enabled: b[82] === 0, protocolShareBps, baseFeeBps: Number(base) / 100_000,
    snapshotFeeBps: Number(base + variable > 100_000_000n ? 100_000_000n : base + variable) / 100_000,
  };
}

export function decodeDlmmPosition(account) {
  const b = bytes(account, POSITION, 8120);
  if (!b) return null;
  // The inline layout has 70 u128 shares, 70 reward rows and 70 fee rows.
  // Wider positions use extension data. Never silently value the first 70 bins.
  const lowerBin = b.readInt32LE(7912);
  const upperBin = b.readInt32LE(7916);
  const count = upperBin - lowerBin + 1;
  if (count < 1 || count > 70) return null;
  return {
    poolAddress: key(b, 8), owner: key(b, 40), lowerBin, upperBin,
    shares: Array.from({ length: count }, (_, i) => u128(b, 72 + i * 16)),
    lockReleasePoint: b.readBigUInt64LE(7992),
  };
}

export function binArrayAddress(poolAddress, index) {
  const seed = Buffer.alloc(8);
  seed.writeBigInt64LE(BigInt(index));
  return findProgramAddress([Buffer.from('bin_array'), pubkeyBytes(poolAddress), seed], DLMM_PROGRAM).address;
}

export function decodeBinArray(account, poolAddress, index) {
  const b = bytes(account, BINS, 10136);
  if (!b || b.readBigInt64LE(8) !== BigInt(index) || key(b, 24) !== poolAddress ||
    b[16] !== 2 || account.address !== binArrayAddress(poolAddress, index)) return null;
  return Array.from({ length: 70 }, (_, i) => {
    const pos = 56 + i * 144;
    return {
      id: index * 70 + i, x: b.readBigUInt64LE(pos), y: b.readBigUInt64LE(pos + 8),
      q64: u128(b, pos + 16), supply: u128(b, pos + 32),
    };
  });
}

export function arrayIndices(pair, position = null) {
  const indices = [pair.activeId];
  if (position) indices.push(position.lowerBin, position.upperBin);
  return [...new Set(indices.map(id => Math.floor(id / 70)))];
}

function decimals(account) {
  if (!account?.exists || account.executable !== false || !TOKEN_PROGRAMS.has(account.owner)) return null;
  const value = decodeMintDecimals(account.data);
  return value !== null && value <= 18 ? value : null;
}

// Normalize both X/SOL and SOL/Y to SOL per whole non-SOL token.
export function solPair(pair, accounts) {
  if (!pair || ![pair.mintX, pair.mintY].includes(WSOL)) return null;
  const solIsX = pair.mintX === WSOL;
  const tokenAddress = solIsX ? pair.mintY : pair.mintX;
  const tokenDecimals = decimals(accounts.get(tokenAddress));
  if (tokenDecimals === null || decimals(accounts.get(WSOL)) !== 9) return null;
  const sign = solIsX ? -1 : 1;
  const ratio = 1 + pair.binStep / 10000;
  const spot = ratio ** (sign * pair.activeId) * 10 ** (tokenDecimals - 9);
  if (!Number.isFinite(spot) || spot <= 0 || Math.abs(pair.activeId * Math.log(ratio)) > 45) return null;
  return { ...pair, tokenAddress, tokenDecimals, sign, ratio, spot };
}

export function readBins(pair, accounts, position = null) {
  const result = new Map();
  for (const index of arrayIndices(pair, position)) {
    const bins = decodeBinArray(accounts.get(binArrayAddress(pair.poolAddress, index)), pair.poolAddress, index);
    if (!bins) continue;
    for (const bin of bins) {
      const expectedPrice = pair.ratio ** bin.id;
      if (bin.supply && (!bin.q64 || Math.abs(Number(bin.q64) / 2 ** 64 / expectedPrice - 1) > 0.001)) continue;
      result.set(bin.id, bin);
    }
  }
  return result;
}

// Apply u128 shares before converting raw token units for display.
export function inventory(pair, bin, shares = bin?.supply) {
  if (!bin || !bin.supply || !shares || shares > bin.supply) return null;
  const x = bin.x * shares / bin.supply;
  const y = bin.y * shares / bin.supply;
  const tokenRaw = pair.sign === 1 ? x : y;
  return {
    tokenRaw, token: Number(tokenRaw) / 10 ** pair.tokenDecimals,
    sol: Number(pair.sign === 1 ? y : x) / 1e9,
  };
}
