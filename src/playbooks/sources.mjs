import { AppError } from '../errors.mjs';
import { number } from './contract.mjs';

// Shared source readers for Playbooks. Each returns { data, coverage } and never throws for
// an upstream failure: the failure is recorded in coverage so the Playbook can degrade.
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const SLOT_SECONDS = 0.4;

export async function attempt(identity, request, { missingCodes = [] } = {}) {
  try {
    const { data, meta } = await request();
    return { data, meta, coverage: { ...identity, requestId: meta?.requestId ?? null, fetchedAt: meta?.fetchedAt ?? null, status: 'success' } };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return {
      data: null,
      error,
      coverage: {
        ...identity, requestId: error.details?.requestId ?? null, fetchedAt: error.details?.fetchedAt ?? null,
        status: missingCodes.includes(error.code) ? 'unavailable' : 'failed', error: error.code,
      },
    };
  }
}

export function skipped(identity, reason) {
  return { data: null, coverage: { ...identity, status: 'skipped', reason } };
}

export function jupiterReady(client) {
  return Boolean(client.jupiter && client.jupiter.configured !== false);
}

// CoinGecko on-chain price for one Solana mint, with the last trade time and pool reserves.
export async function readCoinGeckoPrice(client, address, toolId, id = 'coingecko-price') {
  const path = `/onchain/simple/networks/solana/token_price/${encodeURIComponent(address)}`;
  return attempt({ id, provider: 'coingecko', toolId: 'cg.onchain.token_price' }, async () => {
    const { data, meta } = await client.get(path, { include_total_reserve_in_usd: true, include_24hr_vol: true }, { toolId });
    const attributes = data?.data?.attributes;
    if (!attributes || typeof attributes.token_prices !== 'object' || attributes.token_prices === null) {
      throw new AppError('CoinGecko returned an unexpected price response.', { code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: meta });
    }
    const priceUsd = number(attributes.token_prices[address]);
    if (priceUsd === null) throw new AppError('CoinGecko has no price for this mint.', { code: 'COINGECKO_NO_DATA', status: 404, details: meta });
    const seconds = Number(attributes.last_trade_timestamp?.[address]);
    return {
      data: {
        priceUsd,
        lastTradeAt: Number.isSafeInteger(seconds) && seconds > 0 ? new Date(seconds * 1_000).toISOString() : null,
        reserveUsd: number(attributes.total_reserve_in_usd?.[address]),
        volume24hUsd: number(attributes.h24_volume_usd?.[address]),
      },
      meta,
    };
  }, { missingCodes: ['COINGECKO_NO_DATA', 'COINGECKO_NOT_FOUND'] });
}

export async function readJupiterPrices(client, mints, toolId, id = 'jupiter-price') {
  const identity = { id, provider: 'jupiter', toolId: 'jup.price' };
  if (!jupiterReady(client) || typeof client.jupiter.getPrices !== 'function') return skipped(identity, 'not_configured');
  return attempt(identity, async () => {
    const response = await client.jupiter.getPrices(mints, { toolId });
    const prices = response?.data?.prices;
    if (!Array.isArray(prices) || prices.some(entry => !entry || typeof entry.mint !== 'string')) {
      throw new AppError('Jupiter returned an invalid price list.', { code: 'JUPITER_INVALID_RESPONSE', status: 502 });
    }
    return { data: new Map(prices.map(entry => [entry.mint, entry])), meta: response.meta };
  });
}

export async function readMint(client, address, toolId, id = 'solana.rpc.mint') {
  const identity = { id, provider: 'solana', toolId: 'solana.rpc.mint' };
  if (!client.solana) return skipped(identity, 'not_configured');
  return attempt(identity, () => client.solana.getMint(address, { toolId }), { missingCodes: ['SOLANA_ACCOUNT_NOT_FOUND'] });
}

// Jupiter ExactIn quote. The raw outAmount is converted with the decimals Jupiter or RPC reported.
export async function readQuote(client, { inputMint, outputMint, amount, slippageBps = 50 }, toolId, id) {
  const identity = { id, provider: 'jupiter', toolId: 'cn.solana.jupiter_quote_check' };
  if (!jupiterReady(client) || typeof client.jupiter.getQuote !== 'function') return skipped(identity, 'not_configured');
  return attempt(identity, () => client.jupiter.getQuote({ inputMint, outputMint, amount, slippageBps }, { toolId }), { missingCodes: ['JUPITER_NO_ROUTE'] });
}

export function toRaw(amount, decimals) {
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(decimals)) return null;
  const raw = BigInt(Math.floor(amount * 10 ** Math.min(decimals, 12))) * 10n ** BigInt(Math.max(decimals - 12, 0));
  return raw > 0n ? raw.toString() : null;
}

export function fromRaw(raw, decimals) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isInteger(decimals)) return null;
  return Number(raw) / 10 ** decimals;
}

// Signed difference of value from reference in basis points.
export function bps(value, reference) {
  if (!Number.isFinite(value) || !Number.isFinite(reference) || reference === 0) return null;
  return Math.round(((value - reference) / reference) * 100_000) / 10;
}

function solanaReady(client, method) {
  return Boolean(client.solana && typeof client.solana[method] === 'function');
}

// Several Solana accounts in one call. data.accounts keeps request order.
export async function readAccounts(client, addresses, options, toolId, id = 'solana.rpc.accounts') {
  const identity = { id, provider: 'solana', toolId: 'solana.rpc.accounts' };
  if (!solanaReady(client, 'getAccounts')) return skipped(identity, 'not_configured');
  return attempt(identity, () => client.solana.getAccounts(addresses, options, { toolId }));
}

export async function readEpoch(client, toolId, id = 'solana.rpc.epoch') {
  const identity = { id, provider: 'solana', toolId: 'solana.rpc.epoch' };
  if (!solanaReady(client, 'getEpochInfo')) return skipped(identity, 'not_configured');
  return attempt(identity, () => client.solana.getEpochInfo({ toolId }));
}

export async function readTokenAccounts(client, owner, programId, toolId, id) {
  const identity = { id, provider: 'solana', toolId: 'solana.rpc.token_accounts' };
  if (!solanaReady(client, 'getTokenAccountsByOwner')) return skipped(identity, 'not_configured');
  return attempt(identity, () => client.solana.getTokenAccountsByOwner(owner, programId, { toolId }));
}

export async function readJupiterToken(client, mint, toolId, id = 'jupiter-token') {
  const identity = { id, provider: 'jupiter', toolId: 'jupiter.tokens.v2' };
  if (!jupiterReady(client)) return skipped(identity, 'not_configured');
  return attempt(identity, () => client.jupiter.getToken(mint, { toolId }), { missingCodes: ['JUPITER_TOKEN_NOT_FOUND'] });
}

// Wraps an on-chain protocol reader (see src/onchain-readers.mjs) as a coverage-tracked source.
export async function readOnchain(client, identity, read) {
  if (!solanaReady(client, 'getAccounts')) return skipped({ provider: 'solana', ...identity }, 'not_configured');
  return attempt({ provider: 'solana', ...identity }, read, { missingCodes: ['SOLANA_ACCOUNT_NOT_FOUND'] });
}

export const formatSol = (lamports) => (lamports === null || lamports === undefined ? null : Math.round(lamports / 1e3) / 1e6);
