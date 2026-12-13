import { loadEnv } from './config.mjs';
import { AppError } from './errors.mjs';

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;

function gatewayBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('Set TRACEPIER_GATEWAY_URL to a valid gateway URL.', { code: 'INVALID_GATEWAY_URL', status: 400 });
  }
  const localHttp = url.protocol === 'http:' && LOOPBACK_NAMES.has(url.hostname);
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password || url.search || url.hash) {
    throw new AppError('The gateway URL must use HTTPS or local HTTP and omit credentials, a query, and a fragment.', {
      code: 'INVALID_GATEWAY_URL', status: 400,
    });
  }
  return url.toString().replace(/\/+$/, '');
}

export function createPlatformClient({ gatewayUrl, apiKey = '', fetchImpl = fetch } = {}) {
  const baseUrl = gatewayBaseUrl(gatewayUrl);
  if (apiKey && !/^cnk_[A-Za-z0-9_-]{43}$/.test(apiKey)) {
    throw new AppError('TRACEPIER_API_KEY is not a valid Bearer token.', { code: 'INVALID_GATEWAY_KEY', status: 400 });
  }

  async function request(path, { input, authorized = false, report = false, receipt = false, idempotencyKey } = {}) {
    if (authorized && !apiKey) {
      throw new AppError('Set TRACEPIER_API_KEY to call the gateway.', { code: 'GATEWAY_API_KEY_REQUIRED', status: 401 });
    }
    const headers = { accept: 'application/json' };
    if (authorized) headers.authorization = `Bearer ${apiKey}`;
    if (input !== undefined) headers['content-type'] = 'application/json';
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;

    let response;
    let bodyText;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: input === undefined ? 'GET' : 'POST',
        headers,
        ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      bodyText = await response.text();
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new AppError(timeout ? 'TracePier gateway request timed out.' : 'Could not connect to the TracePier gateway.', {
        code: timeout ? 'GATEWAY_TIMEOUT' : 'GATEWAY_CONNECTION_ERROR', status: 502,
      });
    }

    let body;
    try {
      body = JSON.parse(apiKey ? bodyText.replaceAll(apiKey, '[redacted]') : bodyText);
    } catch {
      throw new AppError('The TracePier gateway returned invalid JSON.', {
        code: 'GATEWAY_INVALID_RESPONSE', status: response.ok ? 502 : response.status,
      });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError('The TracePier gateway returned an unexpected response shape.', { code: 'GATEWAY_INVALID_RESPONSE', status: 502 });
    }
    if (response.ok || (report && body.status === 'failed') || (receipt && body.run && typeof body.run.id === 'string')) return body;

    const { code, message, details } = body.error ?? {};
    throw new AppError(typeof message === 'string' ? message : `The TracePier gateway returned HTTP ${response.status}.`, {
      code: typeof code === 'string' ? code : 'GATEWAY_REQUEST_FAILED', status: response.status, details,
    });
  }

  return {
    list: () => request('/v1/tools'),
    discover: (input) => request('/v1/discover', { input }),
    inspect: (toolId) => request(`/v1/tools/${encodeURIComponent(toolId)}`),
    execute: (toolId, args) => request('/v1/execute', { input: { toolId, arguments: args }, authorized: true, report: true }),
    research: (input) => request('/v1/research', { input, authorized: true, report: true }),
    tokenDueDiligence: (input) => request('/v1/workflows/token-due-diligence', { input, authorized: true, report: true }),
    poolScout: (input) => request('/v1/workflows/solana-pool-scout', { input, authorized: true, report: true }),
    tokenProfile: (input) => request('/v1/workflows/solana-token-profile', { input, authorized: true, report: true }),
    listWorkflows: () => request('/v1/workflows'),
    usage: () => request('/v1/usage', { authorized: true }),
    balance: () => request('/v1/balance', { authorized: true }),
    quote: (toolId, args, maxCostMicros) => request('/v1/quotes', {
      input: { toolId, arguments: args, maxCostMicros }, authorized: true,
    }),
    paidRun: async (quoteId, args, idempotencyKey) => {
      if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
        throw new AppError('A 1–128 character Idempotency-Key without spaces is required.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      return request('/v1/runs', { input: { quoteId, arguments: args }, authorized: true, receipt: true, idempotencyKey });
    },
    receipt: (id) => request(`/v1/runs/${encodeURIComponent(id)}`, { authorized: true }),
    runs: (limit) => request(limit === undefined ? '/v1/runs' : `/v1/runs?${new URLSearchParams({ limit })}`, { authorized: true }),
  };
}

export function platformClientFromEnv() {
  loadEnv();
  const gatewayUrl = process.env.TRACEPIER_GATEWAY_URL;
  const apiKey = process.env.TRACEPIER_API_KEY;
  if (!gatewayUrl && !apiKey) return null;
  return createPlatformClient({ gatewayUrl, apiKey });
}
