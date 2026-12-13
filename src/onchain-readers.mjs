import { AppError } from './errors.mjs';
import {
  DAMM_V2_POOL_SIZE, DAMM_V2_SLICE, KAMINO_MAIN_MARKET, KAMINO_RESERVE_SLICE, KNOWN_KAMINO_RESERVES, KNOWN_STAKE_POOLS,
  PROGRAMS, STAKE_POOL_PROGRAMS, decodeDammV2Pool, decodeKaminoReserve, decodeStakePool,
} from './solana-programs.mjs';

// Readers for protocol state that TracePier decodes from public on-chain accounts. Each returns
// { data, meta } like a provider client and throws AppError when the account does not fit.

function requireSolana(client) {
  if (!client.solana?.getAccounts) throw new AppError('Solana RPC is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
  return client.solana;
}

function notFound(message, meta) {
  return new AppError(message, { code: 'SOLANA_ACCOUNT_NOT_FOUND', status: 404, details: meta });
}

function wrongAccount(message, meta) {
  return new AppError(message, { code: 'SOLANA_ACCOUNT_UNEXPECTED', status: 422, details: meta });
}

export function stakePoolFor(tokenAddress) {
  return KNOWN_STAKE_POOLS[tokenAddress] ?? null;
}

export async function readStakePool(client, { poolAddress, tokenAddress = null }, toolId) {
  const { data, meta } = await requireSolana(client).getAccounts([poolAddress], { length: 346 }, { toolId });
  const account = data.accounts[0];
  if (!account.exists) throw notFound('The stake pool account was not found.', meta);
  if (!STAKE_POOL_PROGRAMS.has(account.owner)) throw wrongAccount('The account is not owned by a supported stake pool program.', meta);
  const pool = decodeStakePool(account.data);
  if (!pool) throw wrongAccount('The account is not an initialized stake pool.', meta);
  if (tokenAddress && pool.poolMint !== tokenAddress) throw wrongAccount('The stake pool does not issue this token.', meta);
  return { data: { address: poolAddress, program: account.owner, slot: data.slot, ...pool }, meta };
}

export function kaminoReserveFor(tokenAddress) {
  return KNOWN_KAMINO_RESERVES[tokenAddress] ?? null;
}

export async function readKaminoReserve(client, { reserveAddress, tokenAddress = null }, toolId) {
  const { data, meta } = await requireSolana(client).getAccounts([reserveAddress], { length: KAMINO_RESERVE_SLICE }, { toolId });
  const account = data.accounts[0];
  if (!account.exists) throw notFound('The Kamino reserve account was not found.', meta);
  if (account.owner !== PROGRAMS.kaminoLend) throw wrongAccount('The account is not owned by Kamino Lend.', meta);
  const reserve = decodeKaminoReserve(account.data);
  if (!reserve) throw wrongAccount('The account is not a Kamino reserve.', meta);
  if (tokenAddress && reserve.mint !== tokenAddress) throw wrongAccount('The reserve lends a different token.', meta);
  return {
    data: { address: reserveAddress, market: reserve.lendingMarket, mainMarket: reserve.lendingMarket === KAMINO_MAIN_MARKET, slot: data.slot, ...reserve },
    meta,
  };
}

// Reads up to 20 Meteora DAMM v2 pools. Accounts that are missing or owned elsewhere come back with an error field.
export async function readDammV2Pools(client, poolAddresses, toolId) {
  const { data, meta } = await requireSolana(client).getAccounts(poolAddresses, { length: DAMM_V2_SLICE }, { toolId });
  const pools = data.accounts.map((account) => {
    if (!account.exists) return { address: account.address, error: 'not_found' };
    if (account.owner !== PROGRAMS.meteoraDammV2) return { address: account.address, error: 'not_damm_v2' };
    const pool = decodeDammV2Pool(account.data);
    return pool ? { address: account.address, ...pool } : { address: account.address, error: 'unreadable' };
  });
  return { data: { slot: data.slot, pools, accountSize: DAMM_V2_POOL_SIZE }, meta };
}
