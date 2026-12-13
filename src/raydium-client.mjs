import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

// Raydium API v3 is a public read API (no key). Raydium describes its values as lookup
// hints, not a settlement source, so TracePier uses them as one input among several.
export const RAYDIUM_API_BASE_URL = 'https://api-v3.raydium.io';
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_POOLS = 20;
export const RAYDIUM_PROGRAMS = Object.freeze({
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'AMM v4',
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'CPMM',
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'CLMM',
});

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegative(value) {
  const number = finite(value);
  return number !== null && number >= 0 ? number : null;
}

function percent(value) {
  const number = finite(value);
  return number !== null && number >= 0 && number <= 100 ? number : null;
}

function token(value) {
  if (!value || typeof value !== 'object' || !MINT.test(value.address ?? '')) return null;
  return {
    address: value.address,
    symbol: typeof value.symbol === 'string' ? value.symbol.slice(0, 40) : null,
    decimals: Number.isInteger(value.decimals) && value.decimals >= 0 && value.decimals <= 255 ? value.decimals : null,
    programId: typeof value.programId === 'string' && MINT.test(value.programId) ? value.programId : null,
  };
}

function decodePools(body, mint) {
  if (body?.success !== true || !Array.isArray(body?.data?.data)) return null;
  const pools = body.data.data.slice(0, MAX_POOLS).flatMap((pool) => {
    const mintA = token(pool?.mintA);
    const mintB = token(pool?.mintB);
    if (!MINT.test(pool?.id ?? '') || !mintA || !mintB || (mintA.address !== mint && mintB.address !== mint)) return [];
    const open = Number(pool.openTime);
    return [{
      address: pool.id,
      type: ['Standard', 'Concentrated'].includes(pool.type) ? pool.type : null,
      programId: MINT.test(pool.programId ?? '') ? pool.programId : null,
      program: RAYDIUM_PROGRAMS[pool.programId] ?? null,
      mintA, mintB,
      priceAInB: nonNegative(pool.price),
      tvlUsd: nonNegative(pool.tvl),
      volume24hUsd: nonNegative(pool.day?.volume),
      feeRate: nonNegative(pool.feeRate),
      burnPercent: percent(pool.burnPercent),
      lpMint: token(pool.lpMint)?.address ?? null,
      launchMigratePool: typeof pool.launchMigratePool === 'boolean' ? pool.launchMigratePool : null,
      openedAt: Number.isSafeInteger(open) && open > 0 ? new Date(open * 1_000).toISOString() : null,
    }];
  });
  return { pools, hasNextPage: body.data.hasNextPage === true, reportedCount: Number.isSafeInteger(body.data.count) ? body.data.count : null };
}

export class RaydiumClient {
  constructor({ baseUrl = RAYDIUM_API_BASE_URL, fetchImpl = fetch, timeoutMs = 10_000, enabled = true } = {}) {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || !['api-v3.raydium.io', 'api-v3-devnet.raydium.io'].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
      throw new Error('The Raydium API base URL must be an HTTPS api-v3.raydium.io URL.');
    }
    this.baseUrl = url.origin;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.enabled = enabled;
  }

  get configured() {
    return this.enabled;
  }

  // Pools that contain the mint, sorted by liquidity (largest first).
  async getPoolsByMint(mint, { pageSize = 10 } = {}) {
    if (!this.enabled) throw new AppError('Raydium is disabled on this gateway.', { code: 'RAYDIUM_DISABLED', status: 503 });
    if (typeof mint !== 'string' || !MINT.test(mint)) throw new AppError('A valid Solana mint is required.', { code: 'INVALID_TOKEN_ADDRESS', status: 400 });
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_POOLS) throw new AppError(`pageSize must be 1–${MAX_POOLS}.`, { code: 'INVALID_ARGUMENT', status: 400 });
    const url = new URL(`${this.baseUrl}/pools/info/mint`);
    url.search = new URLSearchParams({ mint1: mint, poolType: 'all', poolSortField: 'liquidity', sortType: 'desc', pageSize: String(pageSize), page: '1' }).toString();
    const requestId = randomUUID();
    const startedAt = Date.now();
    let response;
    const provenance = () => ({
      provider: 'raydium', requestId, fetchedAt: new Date().toISOString(), latencyMs: Date.now() - startedAt,
      sourceUrl: url.toString(), upstreamStatus: response?.status,
    });
    let text;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
      });
      text = await response.text();
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new AppError(timeout ? 'Raydium request timed out.' : 'Could not connect to Raydium.', {
        code: timeout ? 'RAYDIUM_TIMEOUT' : 'RAYDIUM_NETWORK_ERROR', status: 502, details: provenance(),
      });
    }
    if (!response.ok) {
      throw new AppError(`Raydium returned HTTP ${response.status}.`, {
        code: response.status === 429 ? 'RAYDIUM_RATE_LIMITED' : 'RAYDIUM_REQUEST_FAILED', status: response.status === 429 ? 429 : 502, details: provenance(),
      });
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new AppError('Raydium returned invalid JSON.', { code: 'RAYDIUM_INVALID_RESPONSE', status: 502, details: provenance() });
    }
    const decoded = decodePools(body, mint);
    if (!decoded) throw new AppError('Raydium returned an unexpected pool response.', { code: 'RAYDIUM_INVALID_RESPONSE', status: 502, details: provenance() });
    return { data: { mint, ...decoded }, meta: provenance() };
  }
}
