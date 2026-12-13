import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

const LIST_ENDPOINTS = new Set(['/coins/categories', '/insights', '/derivatives/underlyings']);
const COIN_OHLC_ENDPOINT = /^\/coins\/[a-z0-9][a-z0-9_-]{0,127}\/ohlc$/;

export class CoinGeckoClient {
  constructor({ apiKey, baseUrl, keyHeader = 'x-cg-pro-api-key', fetchImpl = fetch, timeoutMs = 15_000 }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.keyHeader = keyHeader;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async get(path, query = {}) {
    if (!this.apiKey) {
      throw new AppError('CoinGecko API key is not configured. Add CG_API_KEY to your .env file.', {
        code: 'COINGECKO_API_KEY_MISSING',
        status: 503,
      });
    }

    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }

    const requestId = randomUUID();
    const startedAt = Date.now();
    let response;
    let payload;
    const provenance = () => ({
      provider: 'coingecko',
      requestId,
      fetchedAt: new Date().toISOString(),
      latencyMs: Date.now() - startedAt,
      sourceUrl: url.toString(),
      upstreamStatus: response?.status,
    });

    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          [this.keyHeader]: this.apiKey,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
      if (response.ok) payload = JSON.parse(await response.text());
      else void response.body?.cancel().catch(() => {});
    } catch (error) {
      if (response?.ok && error instanceof SyntaxError) {
        throw new AppError('CoinGecko returned an invalid JSON response.', {
          code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: provenance(),
        });
      }
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new AppError(timeout ? 'CoinGecko request timed out.' : 'Could not connect to CoinGecko.', {
        code: timeout ? 'COINGECKO_TIMEOUT' : 'COINGECKO_NETWORK_ERROR',
        status: 502,
        details: provenance(),
      });
    }

    if (!response.ok) {
      const status = response.status === 429 ? 429 : response.status >= 500 ? 502 : response.status;
      const code = response.status === 429
        ? 'COINGECKO_RATE_LIMITED'
        : response.status === 401 || response.status === 403
          ? 'COINGECKO_AUTH_ERROR'
          : response.status === 404
            ? 'COINGECKO_NOT_FOUND'
            : 'COINGECKO_REQUEST_FAILED';
      const message = response.status === 429
        ? 'CoinGecko rate limit reached. Retry after the rate-limit window.'
        : response.status === 401 || response.status === 403
          ? 'CoinGecko rejected the API key or the key does not have access to this endpoint.'
          : response.status === 404
            ? 'CoinGecko could not find the requested resource.'
            : `CoinGecko returned HTTP ${response.status}.`;
      throw new AppError(message, {
        code,
        status,
        details: provenance(),
      });
    }

    const acceptsList = LIST_ENDPOINTS.has(normalizedPath) || COIN_OHLC_ENDPOINT.test(normalizedPath);
    if (!payload || typeof payload !== 'object' || (Array.isArray(payload) && !acceptsList)) {
      throw new AppError('CoinGecko returned an unexpected response shape.', {
        code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: provenance(),
      });
    }

    return { data: payload, meta: provenance() };
  }
}
