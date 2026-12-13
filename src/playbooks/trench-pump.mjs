import { findProgramAddress, PROGRAMS, pubkeyBytes, WSOL } from '../solana-programs.mjs';
import { encodeBase58 } from '../solana-client.mjs';

// pump-fun/pump-public-docs, idl/pump.json BondingCurve and migrate_v2,
// idl/pump_amm.json Pool. See the paired WINGS mainnet capture in trench.test.mjs.
export const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const SWAP = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const CURVE_DISC = Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]);
const POOL_DISC = Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]);

export function pumpCurveAddress(mint) {
  return findProgramAddress([Buffer.from('bonding-curve'), pubkeyBytes(mint)], PUMP).address;
}

function bytesOf(account, owner, address, disc, length) {
  if (!account?.exists || account.executable || account.owner !== owner || account.address !== address
    || !(account.data instanceof Uint8Array) || account.data.length < length) return null;
  const data = Buffer.from(account.data);
  return disc.equals(data.subarray(0, 8)) ? data : null;
}

export function decodePumpCurve(account, mint) {
  const address = pumpCurveAddress(mint);
  const data = bytesOf(account, PUMP, address, CURVE_DISC, 49);
  if (!data || data[48] > 1 || data[81] > 1 || data[82] > 1) return null;
  const creator = data.length >= 81 ? encodeBase58(data.subarray(49, 81)) : null;
  const quote = data.length >= 115 ? encodeBase58(data.subarray(83, 115)) : null;
  return {
    address, complete: data[48] === 1, creator: creator === PROGRAMS.system ? null : creator,
    mayhem: data.length >= 82 ? data[81] === 1 : null,
    quoteMint: quote === PROGRAMS.system ? WSOL : quote,
  };
}

// Only index zero with Pump's mint-specific pool authority is the migration pool.
// Other PumpSwap pools with the same two mints can be created independently.
export function pumpPool(mint, quoteMint = WSOL) {
  const base = pubkeyBytes(mint);
  const authority = findProgramAddress([Buffer.from('pool-authority'), base], PUMP).address;
  const pool = findProgramAddress([Buffer.from('pool'), Buffer.alloc(2), pubkeyBytes(authority), base, pubkeyBytes(quoteMint)], SWAP);
  return { ...pool, authority };
}

export function verifyPumpPool(account, mint, quoteMint = WSOL) {
  const { address, bump, authority } = pumpPool(mint, quoteMint);
  const data = bytesOf(account, SWAP, address, POOL_DISC, 107);
  return Boolean(data && data[8] === bump && data.readUInt16LE(9) === 0
    && encodeBase58(data.subarray(11, 43)) === authority
    && encodeBase58(data.subarray(43, 75)) === mint
    && encodeBase58(data.subarray(75, 107)) === quoteMint);
}
