import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';
import { ProviderLane } from './provider-lane.mjs';

export const JUPITER_DEFAULT_BASE_URL = 'https://api.jup.ag/swap/v1';
const ALLOWED_HOSTS = new Set(['api.jup.ag', 'lite-api.jup.ag']);
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RAW = /^(?:0|[1-9]\d{0,19})$/;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_ROUTE_STEPS = 16;
const NO_ROUTE_CODES = new Set(['COULD_NOT_FIND_ANY_ROUTE', 'NO_ROUTES_FOUND', 'TOKEN_NOT_TRADABLE', 'ROUTE_PLAN_DOES_NOT_CONSUME_ALL_THE_AMOUNT']);

export function validateJupiterBaseUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw new Error('JUPITER_API_BASE_URL must be an HTTPS api.jup.ag or lite-api.jup.ag URL without credentials, a query, or a fragment.');
  }
  return url.toString().replace(/\/$/, '');
}

function rawAmount(value) {
  return typeof value === 'string' && RAW.test(value) && BigInt(value) <= MAX_U64 ? value : null;
}

function finite(value) {
  const number = typeof value === 'string' && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) ? Number(value) : value;
  return Number.isFinite(number) ? number : null;
}

function decodeRoute(routePlan) {
  if (!Array.isArray(routePlan) || !routePlan.length || routePlan.length > MAX_ROUTE_STEPS) return null;
  const steps = [];
  for (const step of routePlan) {
    const info = step?.swapInfo;
    const percent = finite(step?.percent);
    if (!info || !MINT.test(info.inputMint ?? '') || !MINT.test(info.outputMint ?? '') || percent === null || percent < 0 || percent > 100) return null;
    steps.push({
      label: typeof info.label === 'string' ? info.label.slice(0, 80) : null,
      ammKey: typeof info.ammKey === 'string' && MINT.test(info.ammKey) ? info.ammKey : null,
      inputMint: info.inputMint,
      outputMint: info.outputMint,
      inAmount: rawAmount(info.inAmount),
      outAmount: rawAmount(info.outAmount),
      feeAmount: rawAmount(info.feeAmount),
      feeMint: typeof info.feeMint === 'string' && MINT.test(info.feeMint) ? info.feeMint : null,
      percent,
    });
  }
  return steps;
}

function decodeQuote(body, request) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const inAmount = rawAmount(body.inAmount);
  const outAmount = rawAmount(body.outAmount);
  const otherAmountThreshold = rawAmount(body.otherAmountThreshold);
  const route = decodeRoute(body.routePlan);
  const slippageBps = Number.isInteger(body.slippageBps) && body.slippageBps >= 0 && body.slippageBps <= 10_000 ? body.slippageBps : null;
  const priceImpactPct = finite(body.priceImpactPct);
  if (body.inputMint !== request.inputMint || body.outputMint !== request.outputMint || body.swapMode !== 'ExactIn'
    || inAmount !== request.amount || !outAmount || !otherAmountThreshold || !route || slippageBps === null || priceImpactPct === null) {
    return null;
  }
  return {
    inputMint: body.inputMint,
    outputMint: body.outputMint,
    inAmount,
    outAmount,
    otherAmountThreshold,
    swapMode: body.swapMode,
    slippageBps,
    priceImpactPct,
    contextSlot: Number.isSafeInteger(body.contextSlot) && body.contextSlot >= 0 ? body.contextSlot : null,
    route,
  };
}

function finitePct(value) {
  const number = finite(value);
  return number !== null && number >= 0 && number <= 100 ? number : null;
}

function bool(value) {
  return typeof value === 'boolean' ? value : null;
}

function decodeToken(body, mint) {
  if (!Array.isArray(body)) return undefined;
  const token = body.find((entry) => entry?.id === mint);
  if (!token) return null;
  const audit = token.audit && typeof token.audit === 'object' ? token.audit : {};
  const createdAt = typeof token.firstPool?.createdAt === 'string' && Number.isFinite(Date.parse(token.firstPool.createdAt))
    ? new Date(token.firstPool.createdAt).toISOString() : null;
  return {
    mint,
    name: typeof token.name === 'string' ? token.name.slice(0, 120) : null,
    symbol: typeof token.symbol === 'string' ? token.symbol.slice(0, 40) : null,
    isVerified: bool(token.isVerified),
    organicScore: finitePct(token.organicScore),
    organicScoreLabel: ['high', 'medium', 'low'].includes(token.organicScoreLabel) ? token.organicScoreLabel : null,
    holderCount: Number.isSafeInteger(token.holderCount) && token.holderCount >= 0 ? token.holderCount : null,
    liquidityUsd: finite(token.liquidity),
    firstPoolCreatedAt: createdAt,
    tags: Array.isArray(token.tags) ? token.tags.filter((tag) => typeof tag === 'string').slice(0, 20).map((tag) => tag.slice(0, 40)) : [],
    audit: {
      isSus: audit.isSus === true,
      mintAuthorityDisabled: bool(audit.mintAuthorityDisabled),
      freezeAuthorityDisabled: bool(audit.freezeAuthorityDisabled),
      topHoldersPct: finitePct(audit.topHoldersPercentage),
      devBalancePct: finitePct(audit.devBalancePercentage),
    },
  };
}

const MAX_PRICE_IDS = 50;
const MAX_LEND_TOKENS = 64;

function nonNegative(value) {
  const number = finite(value);
  return number !== null && number >= 0 ? number : null;
}

function isoOrNull(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

// Price API v3: an object keyed by mint. Jupiter omits mints it cannot price reliably.
function decodePrices(body, mints) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return mints.map((mint) => {
    const entry = body[mint];
    const usdPrice = nonNegative(entry?.usdPrice);
    if (!entry || typeof entry !== 'object' || usdPrice === null) return { mint, priced: false };
    return {
      mint, priced: true, usdPrice,
      liquidityUsd: nonNegative(entry.liquidity),
      priceChange24hPct: finite(entry.priceChange24h),
      blockId: Number.isSafeInteger(entry.blockId) && entry.blockId >= 0 ? entry.blockId : null,
      decimals: Number.isInteger(entry.decimals) && entry.decimals >= 0 && entry.decimals <= 255 ? entry.decimals : null,
      createdAt: isoOrNull(entry.createdAt),
    };
  });
}

// Converts a raw integer string to a decimal number with the given decimals. Precision loss
// above 2^53 base units is acceptable for reporting sizes and shares.
function units(raw, decimals) {
  const value = rawAmount(raw);
  return value === null || !Number.isInteger(decimals) ? null : Number(value) / 10 ** decimals;
}

// Rates are integers in 1e4 units (basis points): 315 means 3.15% a year.
function rateBps(value) {
  const number = finite(value);
  return number !== null && Number.isInteger(number) && number >= 0 && number <= 1_000_000 ? number : null;
}

// Lend API v1 earn/tokens. Amounts are base units of the underlying asset.
function decodeLendTokens(body) {
  if (!Array.isArray(body)) return null;
  return body.slice(0, MAX_LEND_TOKENS).flatMap((entry) => {
    const asset = entry?.asset;
    const decimals = Number.isInteger(asset?.decimals) && asset.decimals >= 0 && asset.decimals <= 255 ? asset.decimals : null;
    if (!MINT.test(entry?.address ?? '') || !MINT.test(entry?.assetAddress ?? '') || asset?.address !== entry.assetAddress || decimals === null) return [];
    const liquidity = entry.liquiditySupplyData && typeof entry.liquiditySupplyData === 'object' ? entry.liquiditySupplyData : {};
    const shareDecimals = Number.isInteger(entry.decimals) && entry.decimals >= 0 && entry.decimals <= 255 ? entry.decimals : null;
    const supplyRateBps = rateBps(entry.supplyRate);
    const rewardsRateBps = rateBps(entry.rewardsRate);
    const totalRateBps = rateBps(entry.totalRate);
    const updated = Number(liquidity.lastUpdateTimestamp);
    return [{
      lendingId: Number.isSafeInteger(entry.id) ? entry.id : null,
      jlTokenMint: entry.address,
      symbol: typeof entry.symbol === 'string' ? entry.symbol.slice(0, 40) : null,
      shareDecimals,
      asset: {
        mint: entry.assetAddress,
        symbol: typeof asset.symbol === 'string' ? asset.symbol.slice(0, 40) : null,
        name: typeof asset.name === 'string' ? asset.name.slice(0, 120) : null,
        decimals,
        priceUsd: nonNegative(asset.price),
        coingeckoId: typeof asset.coingeckoId === 'string' ? asset.coingeckoId.slice(0, 120) : null,
        priceUpdatedAt: isoOrNull(asset.updatedAt),
      },
      supplyRateBps, rewardsRateBps, totalRateBps,
      totalAssetsRaw: rawAmount(entry.totalAssets),
      totalAssets: units(entry.totalAssets, decimals),
      totalSharesRaw: rawAmount(entry.totalSupply),
      // Underlying assets per one whole jlToken share.
      sharePrice: shareDecimals === null ? null : units(entry.convertToAssets, decimals),
      liquidity: {
        supply: units(liquidity.supply, decimals),
        withdrawable: units(liquidity.withdrawable, decimals),
        withdrawalLimit: units(liquidity.withdrawalLimit, decimals),
        withdrawableUntilLimit: units(liquidity.withdrawableUntilLimit, decimals),
        modeWithInterest: bool(liquidity.modeWithInterest),
        updatedAt: Number.isSafeInteger(updated) && updated > 0 ? new Date(updated * 1_000).toISOString() : null,
      },
      rewards: Array.isArray(entry.rewards) ? entry.rewards.length : 0,
    }];
  });
}

export class JupiterClient {
  #lane;

  constructor({ apiKey = '', baseUrl = JUPITER_DEFAULT_BASE_URL, fetchImpl = fetch, timeoutMs = 10_000, requestsPerSecond } = {}) {
    if (requestsPerSecond) {
      this.#lane = new ProviderLane({
        spacing: Math.ceil(1050 / requestsPerSecond), name: 'Jupiter', code: 'JUPITER_RATE_LIMITED',
      });
    }
    this.apiKey = apiKey;
    this.baseUrl = validateJupiterBaseUrl(baseUrl);
    this.keyless = new URL(this.baseUrl).hostname === 'lite-api.jup.ag';
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  // One key budget for quotes, token metadata, prices and lending. No automatic replay.
  dispatch(meter, invoke) {
    if (!this.#lane) return meter(() => invoke(this));
    return this.#lane.dispatch(performance.now() + this.timeoutMs, remaining => meter(() =>
      invoke(new JupiterClient({
        apiKey: this.apiKey, baseUrl: this.baseUrl, timeoutMs: remaining,
        fetchImpl: async (...args) => {
          const response = await this.fetchImpl(...args);
          if (response.status === 429) this.#lane.cool(response.headers?.get?.('retry-after'));
          return response;
        },
      }))));
  }

  get configured() {
    return Boolean(this.apiKey) || this.keyless;
  }

  async getToken(mint) {
    if (this.#lane) return this.dispatch(call => call(), client => client.getToken(mint));
    if (!this.configured) {
      throw new AppError('Jupiter API key is not configured. Add JUPITER_API_KEY to the gateway environment.', {
        code: 'JUPITER_API_KEY_MISSING', status: 503,
      });
    }
    const url = new URL(`${new URL(this.baseUrl).origin}/tokens/v2/search`);
    url.searchParams.set('query', mint);
    const { body, provenance } = await this.#fetchJson(url);
    const token = decodeToken(body, mint);
    if (token === undefined) {
      throw new AppError('Jupiter returned an unexpected token response.', { code: 'JUPITER_INVALID_RESPONSE', status: 502, details: provenance });
    }
    if (token === null) {
      throw new AppError('Jupiter has no token record for this mint.', { code: 'JUPITER_TOKEN_NOT_FOUND', status: 404, details: provenance });
    }
    return { data: token, meta: provenance };
  }

  async getPrices(mints) {
    if (this.#lane) return this.dispatch(call => call(), client => client.getPrices(mints));
    if (!this.configured) {
      throw new AppError('Jupiter API key is not configured. Add JUPITER_API_KEY to the gateway environment.', {
        code: 'JUPITER_API_KEY_MISSING', status: 503,
      });
    }
    const requested = [...new Set(mints)];
    if (!requested.length || requested.length > MAX_PRICE_IDS || requested.some((mint) => typeof mint !== 'string' || !MINT.test(mint))) {
      throw new AppError(`Provide 1–${MAX_PRICE_IDS} Solana mint addresses.`, { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const url = new URL(`${new URL(this.baseUrl).origin}/price/v3`);
    url.searchParams.set('ids', requested.join(','));
    const { body, provenance } = await this.#fetchJson(url);
    const prices = decodePrices(body, requested);
    if (!prices) {
      throw new AppError('Jupiter returned an unexpected price response.', { code: 'JUPITER_INVALID_RESPONSE', status: 502, details: provenance });
    }
    return { data: { prices }, meta: provenance };
  }

  async getLendTokens() {
    if (this.#lane) return this.dispatch(call => call(), client => client.getLendTokens());
    if (!this.configured) {
      throw new AppError('Jupiter API key is not configured. Add JUPITER_API_KEY to the gateway environment.', {
        code: 'JUPITER_API_KEY_MISSING', status: 503,
      });
    }
    const url = new URL(`${new URL(this.baseUrl).origin}/lend/v1/earn/tokens`);
    const { body, provenance } = await this.#fetchJson(url);
    const tokens = decodeLendTokens(body);
    if (!tokens) {
      throw new AppError('Jupiter returned an unexpected Lend response.', { code: 'JUPITER_INVALID_RESPONSE', status: 502, details: provenance });
    }
    return { data: { tokens }, meta: provenance };
  }

  async #fetchJson(url) {
    const requestId = randomUUID();
    const startedAt = Date.now();
    let response;
    const provenance = () => ({
      provider: 'jupiter', requestId, fetchedAt: new Date().toISOString(), latencyMs: Date.now() - startedAt,
      sourceUrl: url.toString(), upstreamStatus: response?.status,
    });
    let text;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}) },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
      text = await response.text();
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new AppError(timeout ? 'Jupiter request timed out.' : 'Could not connect to Jupiter.', {
        code: timeout ? 'JUPITER_TIMEOUT' : 'JUPITER_NETWORK_ERROR', status: 502, details: provenance(),
      });
    }
    if (!response.ok) {
      const code = response.status === 429 ? 'JUPITER_RATE_LIMITED'
        : response.status === 401 || response.status === 403 ? 'JUPITER_AUTH_ERROR' : 'JUPITER_REQUEST_FAILED';
      throw new AppError(`Jupiter returned HTTP ${response.status}.`, { code, status: response.status === 429 ? 429 : 502, details: provenance() });
    }
    try {
      return { body: JSON.parse(text), provenance: provenance() };
    } catch {
      throw new AppError('Jupiter returned invalid JSON.', { code: 'JUPITER_INVALID_RESPONSE', status: 502, details: provenance() });
    }
  }

  async getQuote({ inputMint, outputMint, amount, slippageBps }) {
    if (this.#lane) return this.dispatch(call => call(), client => client.getQuote({ inputMint, outputMint, amount, slippageBps }));
    if (!this.configured) {
      throw new AppError('Jupiter API key is not configured. Add JUPITER_API_KEY to the gateway environment.', {
        code: 'JUPITER_API_KEY_MISSING', status: 503,
      });
    }
    const url = new URL(`${this.baseUrl}/quote`);
    url.searchParams.set('inputMint', inputMint);
    url.searchParams.set('outputMint', outputMint);
    url.searchParams.set('amount', amount);
    url.searchParams.set('slippageBps', String(slippageBps));
    url.searchParams.set('swapMode', 'ExactIn');
    url.searchParams.set('restrictIntermediateTokens', 'true');

    const requestId = randomUUID();
    const startedAt = Date.now();
    let response;
    let text;
    const provenance = () => ({
      provider: 'jupiter',
      requestId,
      fetchedAt: new Date().toISOString(),
      latencyMs: Date.now() - startedAt,
      sourceUrl: url.toString(),
      upstreamStatus: response?.status,
    });

    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}) },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
      text = await response.text();
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new AppError(timeout ? 'Jupiter request timed out.' : 'Could not connect to Jupiter.', {
        code: timeout ? 'JUPITER_TIMEOUT' : 'JUPITER_NETWORK_ERROR', status: 502, details: provenance(),
      });
    }

    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }

    if (!response.ok) {
      const upstreamCode = typeof body?.errorCode === 'string' ? body.errorCode : null;
      if (response.status === 400 && upstreamCode && NO_ROUTE_CODES.has(upstreamCode)) {
        throw new AppError('Jupiter found no route for this swap.', {
          code: 'JUPITER_NO_ROUTE', status: 404, details: { ...provenance(), upstreamCode },
        });
      }
      const code = response.status === 429 ? 'JUPITER_RATE_LIMITED'
        : response.status === 401 || response.status === 403 ? 'JUPITER_AUTH_ERROR'
          : response.status === 400 ? 'JUPITER_BAD_REQUEST'
            : 'JUPITER_REQUEST_FAILED';
      const status = response.status === 429 ? 429 : 502;
      throw new AppError(`Jupiter returned HTTP ${response.status}.`, {
        code, status, details: { ...provenance(), ...(upstreamCode === 'INVALID_MINT' ? { upstreamCode } : {}) },
      });
    }

    const quote = decodeQuote(body, { inputMint, outputMint, amount });
    if (!quote) {
      throw new AppError('Jupiter returned a quote that does not match the request.', {
        code: 'JUPITER_INVALID_RESPONSE', status: 502, details: provenance(),
      });
    }
    return { data: quote, meta: provenance() };
  }
}
