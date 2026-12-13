import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { kaminoReserveFor, readDammV2Pools, readKaminoReserve, readStakePool, stakePoolFor } from '../onchain-readers.mjs';
import { KNOWN_KAMINO_RESERVES, KNOWN_STAKE_POOLS } from '../solana-programs.mjs';

// Single-source tools that decode public protocol accounts straight from Solana RPC.
// Protocol HTTP APIs are not used: their terms do not grant commercial reuse (docs/playbooks-research.md).
const ADDRESS = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function onlyKeys(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('arguments must be a JSON object.');
  const unknown = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknown) throw invalid(`Unsupported argument: ${unknown}.`);
}

function exactlyOne(input, names) {
  const given = names.filter((name) => input[name] !== undefined);
  if (given.length !== 1) throw invalid(`Provide exactly one of ${names.join(' or ')}.`);
  return given[0];
}

const knownList = (map) => Object.entries(map).map(([mint, { symbol }]) => `${symbol} (${mint})`).join(', ');

export const STAKE_POOL = {
  id: 'solana.rpc.stake_pool',
  name: 'Liquid staking pool state',
  description: 'Read a Solana liquid staking pool straight from its on-chain account: SOL per token, total staked SOL, token supply, epoch fee, the epoch it was last updated, and its manager and staker. Works for SPL and Sanctum stake pools such as JitoSOL, bSOL, and jupSOL.',
  tags: ['solana', 'liquid staking', 'lst', 'stake pool', 'jitosol', 'jito', 'bsol', 'jupsol', 'sanctum', 'exchange rate', 'on-chain'],
  provider: 'solana',
  maxProviderCalls: 1,
  endpoint: 'getMultipleAccounts (stake pool account)',
  docsUrl: 'https://spl.solana.com/stake-pool/overview',
  required: [],
  input: { tokenAddress: `LST mint, one of ${knownList(KNOWN_STAKE_POOLS)}`, poolAddress: 'stake pool account address (instead of tokenAddress)' },
  inputSchema: { type: 'object', properties: { tokenAddress: ADDRESS, poolAddress: ADDRESS }, additionalProperties: false },
  examples: [{ tokenAddress: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn' }],
  prepare(input = {}) {
    onlyKeys(input, ['tokenAddress', 'poolAddress']);
    const field = exactlyOne(input, ['tokenAddress', 'poolAddress']);
    const address = validateTokenAddress(input[field], 'solana');
    const known = field === 'tokenAddress' ? stakePoolFor(address) : null;
    if (field === 'tokenAddress' && !known) throw invalid(`TracePier knows the stake pools for ${knownList(KNOWN_STAKE_POOLS)}. Pass poolAddress for others.`);
    return async (client) => {
      const { data, meta } = await readStakePool(client, { poolAddress: known?.pool ?? address, tokenAddress: field === 'tokenAddress' ? address : null }, STAKE_POOL.id);
      return { status: 'complete', data: { network: 'solana', symbol: known?.symbol ?? KNOWN_STAKE_POOLS[data.poolMint]?.symbol ?? null, ...data }, meta };
    };
  },
};

export const KAMINO_RESERVE = {
  id: 'solana.rpc.kamino_reserve',
  name: 'Kamino Lend reserve state',
  description: 'Read a Kamino Lend reserve from its on-chain account: liquidity available to withdraw right now, amount borrowed, utilization, the oracle price Kamino uses and when it was set, and the market it belongs to.',
  tags: ['solana', 'kamino', 'lending', 'lend', 'reserve', 'utilization', 'withdraw', 'liquidity', 'yield', 'usdc', 'on-chain'],
  provider: 'solana',
  maxProviderCalls: 1,
  endpoint: 'getMultipleAccounts (Kamino reserve account)',
  docsUrl: 'https://github.com/Kamino-Finance/klend',
  required: [],
  input: { tokenAddress: `asset mint for a main-market reserve, one of ${knownList(KNOWN_KAMINO_RESERVES)}`, reserveAddress: 'any Kamino reserve account (instead of tokenAddress)' },
  inputSchema: { type: 'object', properties: { tokenAddress: ADDRESS, reserveAddress: ADDRESS }, additionalProperties: false },
  examples: [{ tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }],
  prepare(input = {}) {
    onlyKeys(input, ['tokenAddress', 'reserveAddress']);
    const field = exactlyOne(input, ['tokenAddress', 'reserveAddress']);
    const address = validateTokenAddress(input[field], 'solana');
    const known = field === 'tokenAddress' ? kaminoReserveFor(address) : null;
    if (field === 'tokenAddress' && !known) throw invalid(`TracePier knows the Kamino main-market reserves for ${knownList(KNOWN_KAMINO_RESERVES)}. Pass reserveAddress for others.`);
    return async (client) => {
      const { data, meta } = await readKaminoReserve(client, { reserveAddress: known?.reserve ?? address, tokenAddress: field === 'tokenAddress' ? address : null }, KAMINO_RESERVE.id);
      return { status: 'complete', data: { network: 'solana', protocol: 'Kamino Lend', symbol: KNOWN_KAMINO_RESERVES[data.mint]?.symbol ?? null, ...data }, meta };
    };
  },
};

export const DAMM_V2_POOLS = {
  id: 'solana.rpc.meteora_damm_v2_pools',
  name: 'Meteora DAMM v2 pool locks',
  description: 'Read up to 20 Meteora DAMM v2 pools from their on-chain accounts: both token mints, total liquidity, the share of liquidity permanently locked, whether the pool is full range, and whether trading is enabled.',
  tags: ['solana', 'meteora', 'damm', 'damm v2', 'pool', 'lp lock', 'locked liquidity', 'permanent lock', 'rug', 'on-chain'],
  provider: 'solana',
  maxProviderCalls: 1,
  endpoint: 'getMultipleAccounts (DAMM v2 pool accounts)',
  docsUrl: 'https://docs.meteora.ag/overview/products/damm-v2/what-is-damm-v2',
  required: ['poolAddresses'],
  input: { poolAddresses: 'array of 1–20 DAMM v2 pool addresses' },
  inputSchema: {
    type: 'object',
    properties: { poolAddresses: { type: 'array', items: ADDRESS, minItems: 1, maxItems: 20, uniqueItems: true } },
    required: ['poolAddresses'], additionalProperties: false,
  },
  examples: [{ poolAddresses: ['8LNjmyEnMxm2f7NYSGPK3X3iGo5kjs3Q5dSsvgdtDLo4'] }],
  prepare(input) {
    onlyKeys(input, ['poolAddresses']);
    const { poolAddresses } = input;
    if (!Array.isArray(poolAddresses) || poolAddresses.length < 1 || poolAddresses.length > 20 || new Set(poolAddresses).size !== poolAddresses.length) {
      throw invalid('poolAddresses must list 1–20 different pool addresses.');
    }
    const addresses = poolAddresses.map((address) => validateTokenAddress(address, 'solana'));
    return async (client) => {
      const { data, meta } = await readDammV2Pools(client, addresses, DAMM_V2_POOLS.id);
      const read = data.pools.filter((pool) => !pool.error).length;
      return {
        status: read === addresses.length ? 'complete' : read ? 'partial' : 'no_data',
        data: {
          network: 'solana', protocol: 'Meteora DAMM v2', slot: data.slot, pools: data.pools,
          notes: ['permanentLockPct is the share of pool liquidity locked forever. Liquidity in vesting or third-party lockers is not counted.'],
        },
        meta,
      };
    };
  },
};

export const ONCHAIN_TOOLS = [STAKE_POOL, KAMINO_RESERVE, DAMM_V2_POOLS];
