import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { isIP } from 'node:net';
import { JUPITER_DEFAULT_BASE_URL, validateJupiterBaseUrl } from './jupiter-client.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseEnvFile(contents) {
  const values = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

// Canonical names win within one source. A process override beats either spelling in .env.
function canonicalSettings(env) {
  for (const name of Object.keys(env)) {
    if (name.startsWith('CRYPTONODE_')) env[name.replace(/^CRYPTONODE_/, 'TRACEPIER_')] ??= env[name];
  }
}

export function loadEnv() {
  canonicalSettings(process.env);
  try {
    const values = parseEnvFile(readFileSync(resolve(ROOT, '.env'), 'utf8'));
    canonicalSettings(values);
    // An explicit RPC override (including a disabled fixture) also replaces its .env failover policy.
    if (process.env.SOLANA_RPC_URL !== undefined) delete values.SOLANA_RPC_PUBLIC_FALLBACK;
    for (const [key, value] of Object.entries(values)) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Explicit opt-in keeps a local key from replacing an intentionally disabled or test RPC.
export function solanaConfig(env) {
  let solanaRpcUrl = env.SOLANA_RPC_URL || '';
  const fallback = env.SOLANA_RPC_PUBLIC_FALLBACK ?? 'false';
  if (!['true', 'false'].includes(fallback)) throw new Error('SOLANA_RPC_PUBLIC_FALLBACK must be true or false.');
  if (solanaRpcUrl === 'helius') {
    const key = env.HELIUS_API_KEY?.trim();
    if (!key || !/^[A-Za-z0-9_-]{1,256}$/.test(key)) throw new Error('Set a valid HELIUS_API_KEY for the Helius mainnet RPC.');
    const url = new URL('https://mainnet.helius-rpc.com/');
    url.searchParams.set('api-key', key);
    solanaRpcUrl = url.href;
  } else if (fallback === 'true') {
    throw new Error('Public failover requires SOLANA_RPC_URL=helius.');
  }
  return { solanaRpcUrl, solanaPublicFallback: fallback === 'true' };
}

export function getConfig() {
  loadEnv();
  const baseUrl = process.env.CG_API_BASE_URL || 'https://pro-api.coingecko.com/api/v3';
  const parsedBase = new URL(baseUrl);
  const allowedHosts = new Set(['pro-api.coingecko.com', 'api.coingecko.com']);
  if (parsedBase.protocol !== 'https:' || !allowedHosts.has(parsedBase.hostname)
    || parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash) {
    throw new Error('CG_API_BASE_URL must be an HTTPS CoinGecko API URL without credentials, a query, or a fragment.');
  }
  const jupiterBaseUrl = validateJupiterBaseUrl(process.env.JUPITER_API_BASE_URL || JUPITER_DEFAULT_BASE_URL);
  const jupiterRps = process.env.JUPITER_REQUESTS_PER_SECOND || '1';
  if (!/^(?:[1-9][0-9]?|100)$/.test(jupiterRps)) throw new Error('JUPITER_REQUESTS_PER_SECOND must be an integer from 1 to 100.');
  const raydiumSetting = (process.env.RAYDIUM_API_ENABLED ?? 'true').trim();
  if (!['true', 'false'].includes(raydiumSetting)) throw new Error('RAYDIUM_API_ENABLED must be true or false.');
  const watchesSetting = (process.env.TRACEPIER_WATCHES ?? 'true').trim();
  if (!['true', 'false'].includes(watchesSetting)) throw new Error('TRACEPIER_WATCHES must be true or false.');
  const attestationKeyFile = process.env.TRACEPIER_ATTESTATION_KEY_FILE?.trim() ?? '';
  if (attestationKeyFile && !attestationKeyFile.startsWith('/')) throw new Error('TRACEPIER_ATTESTATION_KEY_FILE must be an absolute path.');
  const providerKeySecretFile = process.env.TRACEPIER_PROVIDER_KEY_SECRET_FILE?.trim() ?? '';
  if (providerKeySecretFile && !providerKeySecretFile.startsWith('/')) throw new Error('TRACEPIER_PROVIDER_KEY_SECRET_FILE must be an absolute path.');
  const ttl = process.env.TRACEPIER_RESULT_TTL_SECONDS || '0';
  if (!/^\d{1,9}$/.test(ttl)) throw new Error('TRACEPIER_RESULT_TTL_SECONDS must be a non-negative integer.');
  const signupCredit = process.env.TRACEPIER_SIGNUP_CREDIT_MICROS || '0';
  if (!/^\d{1,9}$/.test(signupCredit)) throw new Error('TRACEPIER_SIGNUP_CREDIT_MICROS must be a non-negative integer.');
  const publicOrigin = process.env.TRACEPIER_PUBLIC_ORIGIN || '';
  if (publicOrigin) {
    const location = new URL(publicOrigin);
    if (location.protocol !== 'https:' || publicOrigin !== location.origin) {
      throw new Error('TRACEPIER_PUBLIC_ORIGIN must be an HTTPS origin without a path.');
    }
  }
  const previousPublicOrigin = process.env.TRACEPIER_PREVIOUS_PUBLIC_ORIGIN || '';
  const previousPublicHosts = new Set();
  for (const origin of previousPublicOrigin.split(',').filter(Boolean)) {
    const previous = new URL(origin);
    if (!publicOrigin || previous.protocol !== 'https:' || previous.origin !== origin || origin === publicOrigin) {
      throw new Error('The previous public origin must be a different HTTPS origin without a path.');
    }
    previousPublicHosts.add(previous.host);
  }
  const docsTarget = process.env.TRACEPIER_DOCS_URL?.trim();
  const docsUrl = docsTarget ? new URL(docsTarget) : null;
  if (docsUrl && (docsUrl.protocol !== 'https:' || docsUrl.username || docsUrl.password)) {
    throw new Error('TRACEPIER_DOCS_URL must be an HTTPS URL without credentials.');
  }
  const trustedProxyIp = process.env.TRACEPIER_TRUSTED_PROXY_IP || '';
  const trustedProxyClientIpHeader = process.env.TRACEPIER_TRUSTED_PROXY_CLIENT_IP_HEADER || 'x-real-ip';
  if (trustedProxyIp && (!publicOrigin || !isIP(trustedProxyIp))) {
    throw new Error('TRACEPIER_TRUSTED_PROXY_IP requires a literal proxy IP and TRACEPIER_PUBLIC_ORIGIN.');
  }
  if (!['x-real-ip', 'cf-connecting-ip'].includes(trustedProxyClientIpHeader)) {
    throw new Error('Use x-real-ip or cf-connecting-ip for the client address header.');
  }
  const privyAppId = process.env.PRIVY_APP_ID?.trim() ?? '';
  const privyClientId = process.env.PRIVY_CLIENT_ID?.trim() ?? '';
  const privyAppSecret = process.env.PRIVY_APP_SECRET?.trim() ?? '';
  const validId = (value) => /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if ((privyAppId && !validId(privyAppId)) || (privyClientId && !validId(privyClientId))) {
    throw new Error('Privy app and client IDs must use letters, numbers, hyphens or underscores.');
  }
  const hasPrivyCredentials = Boolean(privyAppId && privyAppSecret);
  const customerAccounts = process.env.TRACEPIER_ACCOUNTS === 'true'
    || (process.env.TRACEPIER_ACCOUNTS === undefined && hasPrivyCredentials);
  const usePrivy = customerAccounts && hasPrivyCredentials;
  const host = process.env.HOST || '127.0.0.1';
  const localPrivy = usePrivy && !publicOrigin && ['127.0.0.1', '::1'].includes(host);

  return {
    apiKey: process.env.CG_API_KEY || '',
    apiBaseUrl: parsedBase.toString().replace(/\/$/, ''),
    apiKeyHeader: process.env.CG_API_KEY_HEADER || 'x-cg-pro-api-key',
    ...solanaConfig(process.env),
    jupiterApiKey: process.env.JUPITER_API_KEY?.trim() || '',
    jupiterBaseUrl,
    jupiterRequestsPerSecond: Number(jupiterRps),
    raydiumEnabled: raydiumSetting === 'true',
    poolWatchDb: process.env.TRACEPIER_POOL_WATCH_DB || '',
    watchesEnabled: watchesSetting === 'true',
    attestationKeyFile,
    providerKeySecretFile,
    gatewayDb: process.env.TRACEPIER_GATEWAY_DB || (localPrivy ? resolve(ROOT, existsSync(resolve(ROOT, '.cryptonode/gateway.sqlite')) ? '.cryptonode/gateway.sqlite' : '.tracepier/gateway.sqlite') : ''),
    coinGeckoManaged: process.env.CG_MANAGED_ACCESS === 'true',
    allowPaidManagedCoinGecko: process.env.CG_ALLOW_PAID_MANAGED_RUNS === 'true',
    rateCardJson: process.env.TRACEPIER_RATE_CARD || '',
    resultTtlSeconds: Number(ttl),
    signupCreditMicros: Number(signupCredit),
    customerAccounts,
    privyAppId: usePrivy ? privyAppId : '',
    privyClientId: usePrivy ? privyClientId : '',
    privyAppSecret: usePrivy ? privyAppSecret : '',
    publicOrigin,
    previousPublicHosts,
    docsUrl: docsUrl?.href ?? '',
    trustedProxyIp,
    trustedProxyClientIpHeader,
    fundingNetwork: process.env.TRACEPIER_SOLANA_PAYMENT_NETWORK || '',
    fundingRecipient: process.env.TRACEPIER_SOLANA_PAYMENT_RECIPIENT || '',
    fundingRpcUrl: process.env.TRACEPIER_SOLANA_PAYMENT_RPC_URL || '',
    host,
    port: Number.parseInt(process.env.PORT || '8787', 10),
    corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:3000').split(',').map((item) => item.trim()).filter(Boolean),
  };
}
