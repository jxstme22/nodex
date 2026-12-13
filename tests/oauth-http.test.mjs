import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GatewayStore } from '../src/gateway-store.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));

function privyFixture() {
  const appId = 'fixture-privy-app';
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), alg: 'ES256', kid: 'fixture-key', use: 'sig' };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return {
    env: { PRIVY_APP_ID: appId, PRIVY_APP_SECRET: 'fixture-privy-secret', CRYPTONODE_FIXTURE_PRIVY_JWK: JSON.stringify(jwk) },
    token(user) {
      const now = Math.floor(Date.now() / 1_000);
      const payload = `${encode({ alg: 'ES256', typ: 'JWT', kid: 'fixture-key' })}.${encode({ aud: appId, iss: 'privy.io', sub: `did:privy:${user}`, iat: now, exp: now + 60, sid: `fixture-${user}` })}`;
      return `${payload}.${sign('sha256', Buffer.from(payload), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    },
  };
}

test('MCP sign-in: an OAuth client registers, a person approves an agent key, and the client connects', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nodex-oauth-http-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const privy = privyFixture();
  const database = join(directory, 'gateway.sqlite');
  const fixtureStore = new GatewayStore(database, { allowTestKeys: true });
  const { session: legacyWorkspace } = fixtureStore.createRegisteredAccount({
    name: 'Legacy workspace', email: 'legacy@example.test', passwordHash: 'fixture', monthlyLimit: 100,
  });
  const legacyTestKey = fixtureStore.createIntegrationKey(legacyWorkspace.id, { mode: 'test' });
  const legacyLiveKey = fixtureStore.createIntegrationKey(legacyWorkspace.id);
  const legacyQuote = fixtureStore.createQuote({
    id: randomUUID(), keyId: legacyWorkspace.id, toolId: 'pb.solana.token_safety',
    inputHash: 'a'.repeat(64), priceMicros: 0, maxCostMicros: 0, maxProviderCalls: 10,
    pricingVersion: 'sandbox', expiresAt: new Date(Date.now() + 90_000).toISOString(),
  });
  fixtureStore.close();
  const child = spawn(process.execPath, ['--import', './tests/fixtures/gateway-fetch.mjs', 'src/server.mjs'], {
    cwd, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      // Agent-key limits on MCP sign-in keys are V2, so this runs on the skills catalog, which keeps them.
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: database, CRYPTONODE_CATALOG: 'skills',
      CRYPTONODE_RATE_CARD: JSON.stringify({ version: 'test', tools: { 'pb.solana.guard': 25_000 } }),
      CRYPTONODE_ACCOUNTS: 'true', CRYPTONODE_PUBLIC_ORIGIN: '', CRYPTONODE_TRUSTED_PROXY_IP: '', PRIVY_CLIENT_ID: '', ...privy.env,
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_ATTESTATION_KEY_FILE: '', CG_API_KEY: '', JUPITER_API_KEY: '',
      SOLANA_RPC_URL: 'https://gateway-fixture.invalid/rpc',
    },
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    lines.close();
  });
  const [ready] = await once(lines, 'line');
  const base = ready.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const request = (route, options = {}) => fetch(base + route, { redirect: 'manual', ...options });
  const json = async (route, options) => {
    const response = await request(route, options);
    return { status: response.status, headers: response.headers, body: await response.json() };
  };

  const unauthenticated = await json('/mcp/oauth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unauthenticated.status, 401);
  const metadataUrl = unauthenticated.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  assert.equal(metadataUrl, `${base}/.well-known/oauth-protected-resource/mcp/oauth`);
  const resource = (await json(new URL(metadataUrl).pathname)).body;
  assert.deepEqual([resource.resource, resource.authorization_servers], [`${base}/mcp/oauth`, [base]]);
  const server = (await json('/.well-known/oauth-authorization-server')).body;
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.equal((await json('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status, 200, '/mcp stays keyless for directories');
  const previousTestAuthorization = { authorization: `Bearer ${legacyTestKey.token}` };
  const previousLiveAuthorization = { authorization: `Bearer ${legacyLiveKey.token}` };
  assert.equal((await json('/v1/me', { headers: previousTestAuthorization })).status, 401);
  assert.equal((await json('/v1/me', { headers: previousLiveAuthorization })).body.key.mode, 'live');
  const postWithLiveKey = (route, body) => json(route, {
    method: 'POST',
    headers: { ...previousLiveAuthorization, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify(body),
  });
  assert.equal((await postWithLiveKey('/v1/runs', { quoteId: legacyQuote.id, arguments: {} })).body.error.code, 'TEST_KEYS_DISABLED');
  assert.equal((await postWithLiveKey('/v1/playbooks/run', {
    playbookId: 'pb.solana.token_safety', arguments: {}, expectedMode: 'test',
  })).body.error.code, 'MODE_MISMATCH');
  assert.deepEqual((await json('/v1/runs', { headers: previousLiveAuthorization })).body.runs, []);
  assert.equal((await json('/mcp', {
    method: 'POST',
    headers: { ...previousTestAuthorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })).status, 401);
  assert.deepEqual((await json('/v1/keys/types')).body.modes, ['live']);
  assert.equal((await json('/v1/sandbox')).status, 410);

  const register = (body) => json(new URL(server.registration_endpoint).pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await register({ redirect_uris: ['http://evil.example/cb'] })).body.error, 'invalid_redirect_uri');
  const redirectUri = 'http://127.0.0.1:33418/callback';
  const client = (await register({ client_name: 'Claude Code', redirect_uris: [redirectUri] })).body;
  assert.match(client.client_id, /^nxc_/);

  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorize = (params) => request(`/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state: 'xyz', ...params })}`);
  const noPkce = await authorize({});
  assert.equal(noPkce.status, 302);
  assert.equal(new URL(noPkce.headers.get('location')).searchParams.get('error'), 'invalid_request');
  assert.equal((await authorize({ redirect_uri: 'http://127.0.0.1:9/other', code_challenge: challenge, code_challenge_method: 'S256' })).status, 400, 'an unregistered redirect is never followed');
  const started = await authorize({ code_challenge: challenge, code_challenge_method: 'S256' });
  const consentPath = started.headers.get('location');
  const requestId = new URL(consentPath, base).searchParams.get('oauth');
  assert.match(consentPath, /^\/dashboard\?oauth=/);

  const dashboard = { 'x-cryptonode-client': 'dashboard', origin: base, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
  const signed = await request('/v1/customer/privy/session', { method: 'POST', headers: dashboard, body: JSON.stringify({ accessToken: privy.token('owner') }) });
  const cookie = signed.headers.get('set-cookie').split(';')[0];
  const { customer } = await signed.json();
  const session = { ...dashboard, cookie, 'x-cryptonode-account': customer.id };
  const refusedKey = await json('/v1/customer/keys', {
    method: 'POST', headers: session, body: JSON.stringify({ name: 'Test', mode: 'test' }),
  });
  assert.equal(refusedKey.status, 400);
  assert.equal(refusedKey.body.error.code, 'TEST_KEYS_DISABLED');
  const liveKey = await json('/v1/customer/keys', {
    method: 'POST', headers: session, body: JSON.stringify({ name: 'Client' }),
  });
  assert.equal(liveKey.status, 201);
  assert.equal(liveKey.body.key.mode, 'live');
  assert.equal((await json(`/v1/customer/oauth/requests/${requestId}`, { headers: session })).body.request.clientName, 'Claude Code');
  assert.equal((await json(`/v1/customer/oauth/requests/${requestId}`, { method: 'POST', headers: { ...session, 'x-cryptonode-client': 'script' }, body: '{"decision":"approve"}' })).status, 403);
  const refusedGrant = await json(`/v1/customer/oauth/requests/${requestId}`, {
    method: 'POST', headers: session, body: '{"decision":"approve","mode":"test"}',
  });
  assert.equal(refusedGrant.body.error.code, 'TEST_KEYS_DISABLED');
  const approved = await json(`/v1/customer/oauth/requests/${requestId}`, {
    method: 'POST', headers: session,
    body: JSON.stringify({ decision: 'approve', kind: 'agent', dailyActionLimitMicros: 25_000_000, approvalAboveMicros: 10_000_000 }),
  });
  const callback = new URL(approved.body.redirect);
  assert.deepEqual([callback.origin + callback.pathname, callback.searchParams.get('state')], [redirectUri, 'xyz']);
  const code = callback.searchParams.get('code');

  const exchange = (fields) => json('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  const grant = { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: client.client_id };
  const legacyCode = randomBytes(32).toString('base64url');
  const store = new GatewayStore(database);
  try {
    store.db.prepare(`
      INSERT INTO gateway_oauth_codes (code_hash, client_id, key_id, redirect_uri, code_challenge, grant_json, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(createHash('sha256').update(legacyCode).digest('hex'), client.client_id, customer.id, redirectUri,
      challenge, JSON.stringify({ kind: 'agent', mode: 'test' }), new Date(Date.now() + 60_000).toISOString());
    assert.deepEqual(store.listIntegrationKeys(legacyWorkspace.id).map(key => key.id), [legacyLiveKey.id]);
  } finally {
    store.close();
  }
  assert.equal((await exchange({ ...grant, code: legacyCode, code_verifier: verifier })).body.error, 'invalid_grant');
  assert.equal((await exchange({ ...grant, code_verifier: randomBytes(48).toString('base64url') })).body.error, 'invalid_grant', 'a wrong verifier is refused');
  const token = await exchange({ ...grant, code_verifier: verifier });
  assert.equal(token.status, 200);
  assert.match(token.body.access_token, /^cnk_/);
  assert.equal(token.body.token_type, 'Bearer');
  assert.equal((await exchange({ ...grant, code_verifier: verifier })).body.error, 'invalid_grant', 'a code works once');

  const mcp = async (method, params) => (await json('/mcp/oauth', {
    method: 'POST',
    headers: { authorization: `Bearer ${token.body.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).body.result;
  await mcp('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'oauth-test', version: '1.0.0' } });
  const allowance = (await mcp('tools/call', { name: 'get_allowance', arguments: {} })).structuredContent;
  assert.deepEqual([allowance.kind, allowance.mode, allowance.allowance.dailyLimitMicros], ['agent', 'live', 25_000_000]);
  const keys = (await json('/v1/customer/keys', { headers: session })).body.keys;
  assert.ok(keys.some((key) => key.label === 'Claude Code (MCP)' && key.oauthClientId === client.client_id));

  const denied = await authorize({ code_challenge: challenge, code_challenge_method: 'S256' });
  const deniedId = new URL(denied.headers.get('location'), base).searchParams.get('oauth');
  const refusal = await json(`/v1/customer/oauth/requests/${deniedId}`, { method: 'POST', headers: session, body: '{"decision":"deny"}' });
  assert.equal(new URL(refusal.body.redirect).searchParams.get('error'), 'access_denied');

  // When a client has reached its registration budget, its existing authorization still works.
  for (let index = 0; index < 19; index += 1) {
    assert.equal((await register({ client_name: `Local fixture ${index}`, redirect_uris: [redirectUri] })).status, 201);
  }
  const throttled = await register({ client_name: 'Local fixture overflow', redirect_uris: [redirectUri] });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get('retry-after'), '900');
  assert.equal(throttled.body.error, 'temporarily_unavailable');
  assert.equal((await authorize({ code_challenge: challenge, code_challenge_method: 'S256' })).status, 302);
});
