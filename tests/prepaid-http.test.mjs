import './helpers/skills-catalog.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../src/gateway-store.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const mint = 'So11111111111111111111111111111111111111112';
const otherMint = '11111111111111111111111111111111';
const profile = { toolId: 'cn.solana.token_profile', arguments: { tokenAddress: mint } };
const rateCard = { version: 'test-v1', tools: { 'cn.solana.mint_authorities': 2_000, 'solana.rpc.mint': 2_000, [profile.toolId]: 12_000 } };

function privyFixture() {
  const appId = 'fixture-privy-app';
  const appSecret = 'fixture-privy-secret';
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const kid = 'fixture-key';
  const jwk = { ...publicKey.export({ format: 'jwk' }), alg: 'ES256', kid, use: 'sig' };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return {
    env: { PRIVY_APP_ID: appId, PRIVY_APP_SECRET: appSecret, CRYPTONODE_FIXTURE_PRIVY_JWK: JSON.stringify(jwk) },
    token(user) {
      const now = Math.floor(Date.now() / 1_000);
      const head = encode({ alg: 'ES256', typ: 'JWT', kid });
      const body = encode({ aud: appId, iss: 'privy.io', sub: `did:privy:${user}`, iat: now, exp: now + 60, sid: `fixture-${user}` });
      const payload = `${head}.${body}`;
      const digest = sign('sha256', Buffer.from(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' });
      return `${payload}.${digest.toString('base64url')}`;
    },
  };
}

async function startServer(t, path, { cgEnabled = true, env = {} } = {}) {
  const child = spawn(process.execPath, ['--import', './tests/fixtures/gateway-fetch.mjs', 'src/server.mjs'], {
    cwd,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      CRYPTONODE_GATEWAY_DB: path,
      CRYPTONODE_RATE_CARD: JSON.stringify(rateCard),
      CRYPTONODE_ACCOUNTS: 'false',
      CRYPTONODE_PUBLIC_ORIGIN: '',
      CRYPTONODE_TRUSTED_PROXY_IP: '',
      PRIVY_APP_ID: '',
      PRIVY_APP_SECRET: '',
      PRIVY_CLIENT_ID: '',
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '',
      CRYPTONODE_SOLANA_PAYMENT_RECIPIENT: '',
      CRYPTONODE_SOLANA_PAYMENT_RPC_URL: '',
      CG_API_BASE_URL: 'https://pro-api.coingecko.com/api/v3',
      CG_API_KEY_HEADER: 'x-cg-pro-api-key',
      CG_API_KEY: 'private-coingecko-credential',
      CG_MANAGED_ACCESS: cgEnabled ? 'true' : '',
      CG_ALLOW_PAID_MANAGED_RUNS: 'true',
      SOLANA_RPC_URL: 'https://gateway-fixture.invalid/private-rpc-credential',
      ...env,
    },
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
    lines.close();
  };
  t.after(stop);
  const [ready] = await Promise.race([
    once(lines, 'line'),
    done.then(([code]) => { throw new Error(`Prepaid fixture server exited before listening (code ${code}).`); }),
  ]);
  const baseUrl = ready.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(baseUrl, ready);
  return {
    baseUrl,
    stop,
    async call(route, { key, input, idempotencyKey, extraHeaders, method = input === undefined ? 'GET' : 'POST' } = {}) {
      const response = await fetch(baseUrl + route, {
        method,
        headers: {
          ...(key ? { authorization: `Bearer ${key.token}` } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
          ...(input !== undefined ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
        body: input === undefined ? undefined : JSON.stringify(input),
      });
      return { status: response.status, headers: response.headers, body: await response.json() };
    },
  };
}

test('operator-issued API keys keep protected Solana top-up intents', { timeout: 10_000 }, async (t) => {
  const { path, store } = await ledger(t);
  const key = store.createKey({ name: 'Primary operator', monthlyLimit: 20 });
  const other = store.createKey({ name: 'Other operator', monthlyLimit: 20 });
  const { call } = await startServer(t, path, { env: {
    CRYPTONODE_SELF_SERVE: 'true',
    CRYPTONODE_SOLANA_PAYMENT_NETWORK: 'devnet',
    CRYPTONODE_SOLANA_PAYMENT_RECIPIENT: 'FvJ8k8HhXp4a3zQyFMZd4FvEqcYdYE7gSZWxrEBRfBsB',
    CRYPTONODE_SOLANA_PAYMENT_RPC_URL: 'https://payment-fixture.invalid/',
  } });
  assert.deepEqual((await call('/health')).body.customerAccess, {
    accounts: false, selfServe: false, sessions: false, topups: { network: 'devnet', minMicros: 1_000_000, maxMicros: 100_000_000 },
  });
  assert.equal((await call('/v1/customer/keys', { input: { name: 'Anonymous' } })).status, 404);
  assert.match(key.token, /^cnk_[a-zA-Z0-9_-]{43}$/);
  assert.equal((await call('/v1/topups', { input: { amountMicros: 1_000_000 } })).status, 401);
  const prepared = await call('/v1/topups', { key, input: { amountMicros: 1_000_000 } });
  assert.equal(prepared.status, 201);
  const { topup } = prepared.body;
  assert.equal(topup.network, 'devnet');
  assert.equal(topup.amountUsdc, '1');
  assert.deepEqual((await call('/v1/topups', { key: other })).body.topups, []);
  assert.equal((await call('/v1/topups', { key })).body.topups[0].id, topup.id);
  const input = { signature: `${'1'.repeat(63)}2` };
  const confirmPath = `/v1/topups/${topup.id}/confirm`;
  assert.equal((await call(confirmPath, { key: other, input })).status, 404);
  assert.equal((await call(confirmPath, { key, input })).body.error.code, 'TOPUP_NOT_FINALIZED');
  assert.equal((await call('/v1/balance', { key })).body.availableMicros, 0);
});

test('Privy customer sessions stay private and execute prepaid quotes from the dashboard origin', { timeout: 10_000 }, async (t) => {
  const { path, store } = await ledger(t);
  const privy = privyFixture();
  const { call, baseUrl } = await startServer(t, path, { env: { CRYPTONODE_ACCOUNTS: 'true', ...privy.env } });
  assert.equal((await call('/v1/customer/session')).body.customer, null);
  const clientHeader = { 'X-CryptoNode-Client': 'dashboard', origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' };
  const signIn = (user, headers = clientHeader) => call('/v1/customer/privy/session', {
    input: { accessToken: privy.token(user) }, extraHeaders: headers,
  });
  assert.equal((await signIn('primary', { ...clientHeader, origin: 'https://other.example' })).status, 403);
  const signed = await signIn('primary');
  assert.equal(signed.status, 200);
  const primary = signed.body.customer;
  assert.equal(primary.authProvider, 'privy');
  assert.equal(primary.email, 'primary@example.test');
  store.creditBalance(primary.id, { reference: 'browser-session-test', amountMicros: 20_000 });
  const key = store.createIntegrationKey(primary.id, { label: 'Browser test integration' });
  assert.equal((await call('/v1/customer/session', { key, input: {}, extraHeaders: clientHeader })).status, 405);
  assert.equal(signed.headers.get('cache-control'), 'no-store');
  const setCookie = signed.headers.get('set-cookie');
  assert.match(setCookie, /^cryptonode_session=cns_[\w-]+; Path=\/v1; Max-Age=604800; HttpOnly; SameSite=Strict$/);
  assert.ok(!JSON.stringify((await call('/health')).body).includes(privy.env.PRIVY_APP_SECRET));
  const cookie = setCookie.split(';')[0];
  assert.equal((await call('/v1/customer/session', { extraHeaders: { cookie } })).body.customer.id, primary.id);
  assert.equal((await call('/v1/balance', { extraHeaders: { cookie } })).body.availableMicros, 20_000);
  assert.equal((await call('/v1/quotes', { input: profile, extraHeaders: { cookie } })).body.error.code, 'DASHBOARD_ORIGIN_REQUIRED');
  assert.equal((await call('/v1/quotes', { input: profile, extraHeaders: { ...clientHeader, origin: 'https://other.example', cookie } })).status, 403);
  assert.equal((await call('/v1/quotes', { input: profile, extraHeaders: { ...clientHeader, cookie } })).body.error.code, 'DASHBOARD_ACCOUNT_REQUIRED');
  const headers = { ...clientHeader, cookie, 'X-CryptoNode-Account': primary.id };
  const quote = (await call('/v1/quotes', { input: profile, extraHeaders: headers })).body.quote;
  const run = (await call('/v1/runs', { input: { quoteId: quote.id, arguments: profile.arguments }, idempotencyKey: 'browser-run', extraHeaders: headers })).body.run;
  assert.equal(run.billing.chargedMicros, 12_000);
  const overview = (await call('/v1/customer/overview?days=30', { extraHeaders: headers })).body;
  assert.equal(overview.balance.availableMicros, 8000);
  assert.equal(overview.activity.totals.successfulProviderCalls, 4);
  assert.equal(overview.activity.totals.chargedMicros, 12_000);
  assert.equal(overview.activity.recentRuns[0].id, run.id);
  assert.equal((await call('/v1/customer/overview?days=9', { extraHeaders: headers })).status, 400);
  const otherCookie = (await signIn('secondary')).headers.get('set-cookie').split(';')[0];
  const switched = { ...headers, cookie: otherCookie };
  assert.equal((await call('/v1/customer/overview', { extraHeaders: switched })).body.error.code, 'DASHBOARD_ACCOUNT_CHANGED');
  assert.equal((await call('/v1/quotes', { input: profile, extraHeaders: switched })).body.error.code, 'DASHBOARD_ACCOUNT_CHANGED');
  assert.equal((await call('/v1/customer/session', { method: 'DELETE', extraHeaders: switched })).body.error.code, 'DASHBOARD_ACCOUNT_CHANGED');
  assert.equal((await call(`/v1/runs/${run.id}`, { extraHeaders: { cookie: otherCookie } })).status, 404);
  assert.deepEqual((await call('/v1/customer/overview', { extraHeaders: { ...clientHeader, cookie: otherCookie } })).body.activity.recentRuns, []);
  const signedOut = await call('/v1/customer/session', { method: 'DELETE', extraHeaders: headers });
  assert.match(signedOut.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await call('/v1/balance', { extraHeaders: { cookie } })).status, 401);
  assert.equal((await call('/v1/balance', { key })).body.availableMicros, 8_000);
});

test('missing Privy settings keep the catalog online and reject all fallback customer sign-ins', { timeout: 10_000 }, async (t) => {
  const { path, store } = await ledger(t);
  const issued = store.createKey({ name: 'Integration', monthlyLimit: 20 });
  const stale = store.createRegisteredAccount({
    name: 'Previously signed in', email: 'legacy@example.test', passwordHash: 'previous-hash', monthlyLimit: 20,
  });
  const publicOrigin = 'https://dashboard.example.test';
  const { call } = await startServer(t, path, { env: {
    CRYPTONODE_ACCOUNTS: 'true', CRYPTONODE_PUBLIC_ORIGIN: publicOrigin, PRIVY_APP_ID: 'incomplete-app-settings',
  } });
  const access = (await call('/health')).body.customerAccess;
  assert.equal(access.accounts, true);
  assert.equal(access.sessions, false);
  assert.equal(access.privy, undefined);
  assert.equal((await call('/v1/tools')).status, 200);

  const extraHeaders = { 'x-cryptonode-client': 'dashboard', origin: publicOrigin, cookie: `cryptonode_session=${stale.token}` };
  const privileged = { key: issued, input: { email: 'legacy@example.test', password: 'another account password' }, extraHeaders };
  const passwordLogin = await call('/v1/customer/session', privileged);
  assert.equal(passwordLogin.status, 405);
  assert.equal(passwordLogin.headers.get('set-cookie'), null);
  assert.equal((await call('/v1/customer/register', privileged)).status, 404);
  assert.equal((await call('/v1/customer/privy/session', privileged)).body.error.code, 'PRIVY_NOT_CONFIGURED');
  assert.equal((await call('/v1/customer/session', { extraHeaders })).body.customer, null);
  assert.equal((await call('/v1/balance', { extraHeaders })).status, 401);
  assert.equal((await call('/v1/customer/keys', { input: {}, extraHeaders })).status, 401);
  assert.equal((await call('/v1/balance', { key: issued })).status, 200);
});

async function ledger(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cryptonode-prepaid-http-'));
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return { store, path };
}

test('customers bring their own CoinGecko key from the dashboard and live runs use it', { timeout: 12_000 }, async (t) => {
  const { store, path } = await ledger(t);
  const privy = privyFixture();
  // The operator's CoinGecko key is configured but not licensed for managed use.
  const { call, baseUrl } = await startServer(t, path, { cgEnabled: false, env: { CRYPTONODE_ACCOUNTS: 'true', ...privy.env } });
  const clientHeader = { 'X-CryptoNode-Client': 'dashboard', origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' };
  const signed = await call('/v1/customer/privy/session', { input: { accessToken: privy.token('primary') }, extraHeaders: clientHeader });
  const customer = signed.body.customer;
  const cookie = signed.headers.get('set-cookie').split(';')[0];
  const headers = { ...clientHeader, cookie, 'X-CryptoNode-Account': customer.id };
  store.creditBalance(customer.id, { reference: 'byok-http-test', amountMicros: 30_000 });
  const workspaceKey = 'CG-workspace-fixture-key';

  assert.equal((await call('/health')).body.features.providerKeys, true);
  const listed = (await call('/v1/tools')).body.tools.find(({ id }) => id === profile.toolId);
  assert.deepEqual(listed.requiresWorkspaceKey, ['coingecko']);
  assert.equal(listed.access, 'available');
  assert.deepEqual((await call('/v1/customer/provider-keys', { extraHeaders: headers })).body, { keys: [], managed: { coingecko: false } });
  const blocked = await call('/v1/quotes', { input: profile, extraHeaders: headers });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'COINGECKO_KEY_REQUIRED');

  const put = (apiKey, extraHeaders = headers) => call('/v1/customer/provider-keys/coingecko', { method: 'PUT', input: { apiKey }, extraHeaders });
  assert.equal((await put(workspaceKey, { cookie })).body.error.code, 'DASHBOARD_ORIGIN_REQUIRED');
  const agentKey = store.createIntegrationKey(customer.id, { label: 'Agent' });
  assert.equal((await call('/v1/customer/provider-keys/coingecko', { key: agentKey, method: 'PUT', input: { apiKey: workspaceKey } })).status, 403);
  assert.equal((await call('/v1/customer/provider-keys', { key: agentKey })).status, 403, 'API keys cannot read workspace provider keys');
  assert.equal((await put('CG-unknown-fixture-key')).body.error.code, 'PROVIDER_KEY_REJECTED');
  assert.equal((await call('/v1/customer/provider-keys/jupiter', { method: 'PUT', input: { apiKey: workspaceKey }, extraHeaders: headers })).body.error.code, 'UNKNOWN_PROVIDER');

  const saved = await put(workspaceKey);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.key.plan, 'pro');
  assert.equal(saved.body.key.planName, 'Analyst');
  assert.equal(saved.body.key.maskedKey, 'CG-…-key');
  const listing = (await call('/v1/customer/provider-keys', { extraHeaders: headers })).body;
  assert.equal(listing.keys.length, 1);
  for (const body of [saved.body, listing]) assert.ok(!JSON.stringify(body).includes(workspaceKey), 'the key never comes back');
  const rows = store.db.prepare('SELECT ciphertext FROM gateway_provider_keys').all();
  assert.ok(rows.length === 1 && !Buffer.from(rows[0].ciphertext).toString('latin1').includes(workspaceKey), 'encrypted at rest');
  assert.equal((await stat(join(dirname(path), 'provider-keys.secret'))).mode & 0o777, 0o600);

  const quote = (await call('/v1/quotes', { input: profile, extraHeaders: headers })).body.quote;
  assert.deepEqual(quote.plan.providerKeys, { coingecko: 'workspace' });
  const run = (await call('/v1/runs', { input: { quoteId: quote.id, arguments: profile.arguments }, idempotencyKey: 'byok-run', extraHeaders: headers })).body.run;
  assert.equal(run.status, 'complete', JSON.stringify(run.result));
  assert.equal(run.billing.chargedMicros, 12_000);
  // The fixture prices SOL at 150.25 only for the workspace key, so this run read CoinGecko with it.
  assert.equal(run.result.data.market.priceUsd, 150.25, 'the run used your key and its result is not held back');
  assert.ok(!JSON.stringify(run).includes(workspaceKey));
  const audit = (await call('/v1/customer/audit', { extraHeaders: headers })).body.events.map(({ action }) => action);
  assert.ok(audit.includes('provider_key.added'));

  const removed = await call('/v1/customer/provider-keys/coingecko', { method: 'DELETE', extraHeaders: headers });
  assert.deepEqual(removed.body, { removed: true });
  assert.equal((await call('/v1/quotes', { input: profile, extraHeaders: headers })).body.error.code, 'COINGECKO_KEY_REQUIRED');
});

test('registered dashboard accounts share prepaid credit across independently revocable API keys', { timeout: 12_000 }, async (t) => {
  const { store, path } = await ledger(t);
  const privy = privyFixture();
  const { call, baseUrl } = await startServer(t, path, { env: {
    CRYPTONODE_ACCOUNTS: 'true',
    ...privy.env,
    CRYPTONODE_SOLANA_PAYMENT_NETWORK: 'devnet',
    CRYPTONODE_SOLANA_PAYMENT_RECIPIENT: 'FvJ8k8HhXp4a3zQyFMZd4FvEqcYdYE7gSZWxrEBRfBsB',
    CRYPTONODE_SOLANA_PAYMENT_RPC_URL: 'https://payment-fixture.invalid/',
  } });
  const browser = { 'x-cryptonode-client': 'dashboard', origin: baseUrl };
  const registration = await call('/v1/customer/privy/session', { input: { accessToken: privy.token('member') }, extraHeaders: browser });
  assert.equal(registration.status, 200);
  const { customer } = registration.body;
  const cookie = registration.headers.get('set-cookie').split(';')[0];
  const session = { ...browser, cookie, 'x-cryptonode-account': customer.id };
  assert.equal(customer.email, 'member@example.test');
  assert.equal((await call('/v1/customer/keys', { input: { name: 'Anonymous' }, extraHeaders: browser })).status, 401);
  assert.equal((await call('/v1/topups', { input: { amountMicros: 1_000_000 }, extraHeaders: session })).body.error.code, 'INTEGRATION_KEY_REQUIRED');

  const first = await call('/v1/customer/keys', { input: { name: 'Agent', expiresInDays: 30 }, extraHeaders: session });
  const second = await call('/v1/customer/keys', { input: { name: 'CLI' }, extraHeaders: session });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const agent = first.body.key;
  const cli = second.body.key;
  const keys = await call('/v1/customer/keys', { extraHeaders: session });
  assert.equal(keys.body.keys.length, 2);
  assert.ok(keys.body.keys.every((key) => !Object.hasOwn(key, 'token')));
  assert.equal((await call('/v1/customer/session', { key: agent, input: {}, extraHeaders: browser })).status, 405);
  assert.equal((await call('/v1/topups', { key: agent, input: { amountMicros: 1_000_000 }, extraHeaders: browser })).status, 401);
  assert.equal((await call('/v1/topups', { input: { amountMicros: 1_000_000 }, extraHeaders: session })).status, 201);
  assert.equal((await call('/v1/balance', { key: agent })).body.availableMicros, 0);

  store.creditBalance(customer.id, { reference: 'verified-account-smoke', amountMicros: 40_000 });
  const budgets = await call('/v1/customer/budgets', {
    method: 'PUT', input: { dailyLimitMicros: 15_000, perCallLimitMicros: 12_000 }, extraHeaders: session,
  });
  assert.equal(budgets.body.dailyLimitMicros, 15_000);
  const { quote } = (await call('/v1/quotes', { input: profile, key: agent })).body;
  const executed = await call('/v1/runs', {
    input: { quoteId: quote.id, arguments: profile.arguments }, key: cli, idempotencyKey: 'registered-account-first-run',
  });
  assert.equal(executed.status, 200);
  assert.equal(executed.body.run.billing.chargedMicros, 12_000);
  const history = await call('/v1/customer/overview', { extraHeaders: session });
  assert.equal(history.body.activity.recentRuns[0].id, executed.body.run.id);
  assert.equal(history.body.balance.availableMicros, 28_000);

  const revoked = await call(`/v1/customer/keys/${agent.id}`, { method: 'DELETE', extraHeaders: session });
  assert.equal(revoked.status, 200);
  assert.equal((await call('/v1/balance', { key: agent })).status, 401);
  assert.equal((await call('/v1/balance', { key: cli })).body.availableMicros, 28_000);
  assert.equal((await call('/v1/customer/session', { method: 'DELETE', extraHeaders: session })).status, 200);
  const login = await call('/v1/customer/privy/session', {
    input: { accessToken: privy.token('member') }, extraHeaders: browser,
  });
  assert.equal(login.body.customer.id, customer.id);
  const quotaOnly = await startServer(t, path, { env: { CRYPTONODE_RATE_CARD: '' } });
  const direct = await quotaOnly.call('/v1/execute', { input: profile, key: cli });
  assert.equal(direct.body.error.code, 'QUOTE_REQUIRED');
});

test('prepaid API quotes and settles a four-call profile with isolated durable replay', { timeout: 10_000 }, async (t) => {
  const { store, path } = await ledger(t);
  const primary = store.createKey({ name: 'Primary', monthlyLimit: 10 });
  const other = store.createKey({ name: 'Other', monthlyLimit: 10 });
  const server = await startServer(t, path);
  const { call } = server;

  assert.equal((await call('/health')).body.billing, 'prepaid');
  const catalog = await call('/v1/tools');
  const entry = catalog.body.tools.find((tool) => tool.id === profile.toolId);
  assert.equal(entry.access, 'available');
  assert.deepEqual(entry.pricing, { model: 'fixed_per_run', currency: 'USD', maxCostMicros: 12_000, version: 'test-v1' });
  assert.equal((await call('/v1/quotes', { input: profile })).status, 401);
  assert.equal((await call('/v1/quotes', { key: primary, input: { ...profile, maxCostMicros: 11_999 } })).body.error.code, 'PRICE_LIMIT_EXCEEDED');
  assert.equal((await call('/v1/quotes', { key: primary, input: { ...profile, arguments: { tokenAddress: 'invalid' } } })).status, 400);

  const quoteResponse = await call('/v1/quotes', { key: primary, input: { ...profile, maxCostMicros: 12_000 } });
  assert.equal(quoteResponse.status, 201, JSON.stringify(quoteResponse.body));
  const { quote } = quoteResponse.body;
  assert.deepEqual({ ...quote, id: null, expiresAt: null }, {
    id: null, toolId: profile.toolId, toolVersion: 1, currency: 'USD', maxCostMicros: 12_000,
    maxProviderCalls: 4, pricingVersion: 'test-v1', expiresAt: null,
    plan: { toolVersion: 1, maxProviderCalls: 4, requirements: { providers: ['coingecko', 'solana'], mode: 'all' } },
  });
  const input = { quoteId: quote.id, arguments: profile.arguments };
  const send = (overrides = {}) => call('/v1/runs', { key: primary, input, idempotencyKey: 'profile-call', ...overrides });
  assert.equal((await send({ key: other })).status, 404);
  assert.equal((await send({ idempotencyKey: null })).status, 400);
  assert.equal((await send()).status, 402);
  assert.deepEqual((await call('/v1/usage', { key: primary })).body.byProvider, {});
  assert.deepEqual((await call('/v1/runs', { key: primary })).body.runs, []);
  assert.deepEqual((await call('/v1/balance', { key: primary })).body, { currency: 'USD', availableMicros: 0, reservedMicros: 0 });

  store.creditBalance(primary.id, { amountMicros: 20_000, reference: 'payment-1' });
  for (const path of ['/v1/execute', '/v1/workflows/solana-token-profile', '/v1/research']) {
    const legacy = await call(path, { key: primary, input: profile });
    assert.equal(legacy.status, 409);
    assert.equal(legacy.body.error.code, 'QUOTE_REQUIRED');
  }
  const executed = await send();
  assert.equal(executed.status, 200, JSON.stringify(executed.body));
  const { run } = executed.body;
  assert.equal(executed.body.replayed, false);
  assert.equal(executed.headers.get('location'), `/v1/runs/${run.id}`);
  assert.equal(executed.headers.get('x-cryptonode-run-id'), run.id);
  assert.equal(run.status, 'complete');
  assert.deepEqual(run.plan, quote.plan);
  assert.equal(run.usage.attemptedProviderCalls, 4);
  assert.equal(run.usage.maxProviderCalls, 4);
  assert.equal(run.usage.attempts.filter((attempt) => attempt.provider === 'coingecko' && attempt.status === 'success').length, 3);
  assert.equal(run.usage.attempts.filter((attempt) => attempt.provider === 'solana' && attempt.status === 'success').length, 1);
  assert.equal(run.billing.chargedMicros, 12_000);
  assert.equal(run.result.data.market.priceUsd, 123.45);
  assert.equal(run.result.data.mint.supplyRaw, '9007199254740993');
  assert.doesNotMatch(JSON.stringify(run), /cnk_|private-coingecko-credential|private-rpc-credential/);
  assert.deepEqual((await call('/v1/balance', { key: primary })).body, { currency: 'USD', availableMicros: 8_000, reservedMicros: 0 });
  assert.equal((await call('/v1/usage', { key: primary })).body.used, 4);
  assert.equal((await call(`/v1/runs/${run.id}`, { key: other })).status, 404);
  assert.deepEqual((await call('/v1/runs', { key: other })).body.runs, []);
  assert.deepEqual((await call(`/v1/runs/${run.id}`, { key: primary })).body.run, run);
  const [summary] = (await call('/v1/runs?limit=1', { key: primary })).body.runs;
  assert.equal(summary.id, run.id);
  assert.equal(summary.usage.attemptedProviderCalls, 4);
  assert.ok(!Object.hasOwn(summary, 'result'));
  const conflict = await send({ input: { ...input, arguments: { tokenAddress: otherMint } } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await send({ idempotencyKey: 'second-execution' })).body.error.code, 'QUOTE_CONSUMED');

  await server.stop();
  const restarted = await startServer(t, path);
  const replay = await restarted.call('/v1/runs', { key: primary, input, idempotencyKey: 'profile-call' });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  assert.deepEqual(replay.body, { run, replayed: true });
  assert.equal((await restarted.call('/v1/usage', { key: primary })).body.used, 4);
  assert.equal((await restarted.call('/v1/balance', { key: primary })).body.availableMicros, 8_000);
});

test('authenticated Streamable HTTP MCP quotes, executes, and retrieves a paid run', { timeout: 10_000 }, async (t) => {
  const { store, path } = await ledger(t);
  const key = store.createKey({ name: 'MCP customer', monthlyLimit: 10 });
  store.creditBalance(key.id, { amountMicros: 5_000, reference: 'mcp-test-credit' });
  const { call } = await startServer(t, path, { cgEnabled: false });
  let requestId = 0;
  const send = (method, params, overrides = {}) => call('/mcp', {
    key,
    input: { jsonrpc: '2.0', id: ++requestId, method, params },
    extraHeaders: { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', ...overrides },
  });
  const mcpHeaders = { accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' };
  const badKey = await call('/mcp', { input: { jsonrpc: '2.0', id: 1, method: 'ping' }, extraHeaders: { ...mcpHeaders, authorization: 'Bearer cnk_not-a-real-key' } });
  assert.equal(badKey.status, 401, 'a key that is present but invalid is refused');
  assert.equal(badKey.headers.get('www-authenticate'), 'Bearer');
  const anonymous = (method, params) => call('/mcp', { input: { jsonrpc: '2.0', id: 1, method, params }, extraHeaders: mcpHeaders });
  assert.equal((await anonymous('ping', {})).status, 200, 'directories can reach the server without a key');
  const anonymousTools = (await anonymous('tools/list', {})).body.result.tools.map(({ name }) => name);
  assert.ok(anonymousTools.includes('guard_action') && anonymousTools.includes('discover_tools'));
  const anonymousSearch = await anonymous('tools/call', { name: 'discover_tools', arguments: { query: 'token safety' } });
  assert.ok(anonymousSearch.body.result.structuredContent.playbooks.length > 0, 'catalog search works without a key');
  for (const [name, args] of [['quote_tool', { toolId: 'cn.solana.mint_authorities', arguments: { tokenAddress: mint } }], ['gateway_balance', {}], ['guard_action', { action: 'transfer', recipient: mint, maxCostMicros: 25_000, idempotencyKey: 'anon-1' }]]) {
    const result = (await anonymous('tools/call', { name, arguments: args })).body.result;
    assert.equal(result.isError, true, `${name} needs a key`);
    assert.equal(result.structuredContent.error.code, 'INVALID_GATEWAY_KEY');
  }
  assert.equal(store.getBalance(key.id).availableMicros, 5_000, 'keyless calls never touch the ledger');
  assert.equal((await send('ping', {}, { origin: 'https://invalid.example' })).status, 403);
  assert.equal((await call('/mcp', { key })).status, 405);
  const session = await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'prepaid-test', version: '1.0.0' } });
  assert.equal(session.body.result.serverInfo.name, 'cryptonode', JSON.stringify(session.body));
  const list = await send('tools/list', {});
  assert.ok(list.body.result.tools.some(({ name }) => name === 'run_quoted_tool'));
  const args = { tokenAddress: mint };
  // Raw source tools are registered but not offered, even when a rate card still prices one.
  const raw = await send('tools/call', { name: 'quote_tool', arguments: { toolId: 'solana.rpc.mint', arguments: args } });
  assert.equal(raw.body.result.structuredContent.error.code, 'TOOL_NOT_OFFERED');
  assert.equal(raw.body.result.structuredContent.error.details.use, 'pb.solana.token_safety');
  const listed = (await send('tools/call', { name: 'list_data_tools', arguments: {} })).body.result.structuredContent.tools;
  assert.ok(listed.length > 0 && listed.every((tool) => tool.class !== 'source'), 'MCP lists skills only');
  assert.equal((await send('tools/call', { name: 'inspect_tool', arguments: { toolId: 'solana.rpc.mint' } })).body.result.isError, true);
  const quote = await send('tools/call', { name: 'quote_tool', arguments: { toolId: 'cn.solana.mint_authorities', arguments: args, maxCostMicros: 2_000 } });
  const quoteId = quote.body.result.structuredContent.quote.id;
  const execute = { name: 'run_quoted_tool', arguments: { quoteId, arguments: args, idempotencyKey: 'mcp-run' } };
  const performed = await send('tools/call', execute);
  assert.equal(performed.body.result.structuredContent.run.billing.chargedMicros, 2_000);
  const retried = await send('tools/call', execute);
  assert.equal(retried.body.result.structuredContent.replayed, true);
  const runId = performed.body.result.structuredContent.run.id;
  const receipt = await send('tools/call', { name: 'get_run_receipt', arguments: { runId } });
  assert.equal(receipt.body.result.structuredContent.run.toolId, 'cn.solana.mint_authorities');
  assert.equal(receipt.body.result.structuredContent.run.status, 'complete');
  assert.equal((await call('/v1/usage', { key })).body.used, 1);
});

test('prepaid API releases the quoted balance on provider failure and replay adds no attempts', { timeout: 10_000 }, async (t) => {
  const { store, path } = await ledger(t);
  const key = store.createKey({ name: 'Customer', monthlyLimit: 3 });
  store.creditBalance(key.id, { amountMicros: 2_000, reference: 'payment-2' });
  const { call } = await startServer(t, path, { cgEnabled: false });
  assert.equal((await call('/v1/quotes', { key, input: profile })).status, 403);
  const args = { tokenAddress: otherMint };
  const issued = await call('/v1/quotes', { key, input: { toolId: 'cn.solana.mint_authorities', arguments: args } });
  assert.equal(issued.status, 201);
  assert.equal(issued.body.quote.maxProviderCalls, 1);
  const input = { quoteId: issued.body.quote.id, arguments: args };
  const failed = await call('/v1/runs', { key, input, idempotencyKey: 'failed-rpc' });
  assert.ok(failed.status >= 400, JSON.stringify(failed.body));
  const { run } = failed.body;
  assert.equal(run.status, 'failed');
  assert.equal(run.billing.chargedMicros, 0);
  assert.deepEqual(run.usage.attempts.map(({ provider, status }) => [provider, status]), [['solana', 'failed']]);
  assert.deepEqual((await call('/v1/balance', { key })).body, { currency: 'USD', availableMicros: 2_000, reservedMicros: 0 });
  const replay = await call('/v1/runs', { key, input, idempotencyKey: 'failed-rpc' });
  assert.equal(replay.status, failed.status);
  assert.deepEqual(replay.body, { run, replayed: true });
  assert.equal((await call('/v1/usage', { key })).body.used, 1);
});
