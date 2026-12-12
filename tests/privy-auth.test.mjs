import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { createCustomerAccount, CUSTOMER_SESSION_COOKIE } from '../src/customer-account.mjs';
import { createCustomerIdentity } from '../src/customer-identity.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { buildPrivyBrowserModule, createPrivyIdentity } from '../src/privy-auth.mjs';

const appId = 'test-app';
const sub = 'did:privy:test-user';
const password = 'a portable workspace passphrase';
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const cookie = ({ token }) => `${CUSTOMER_SESSION_COOKIE}=${token}`;

function privyFixture(t, signupCreditMicros = 0) {
  const store = new GatewayStore(':memory:');
  t.after(() => store.close());
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signer = { key: privateKey, dsaEncoding: 'ieee-p1363' };
  const header = encode({ alg: 'ES256', typ: 'JWT', kid: 'test-key' });
  const tokens = (overrides) => {
    const now = Math.floor(Date.now() / 1000);
    const body = encode({ aud: appId, iss: 'privy.io', sub, iat: now - 10, exp: now + 60, sid: 'test-sid', ...overrides });
    const message = `${header}.${body}`;
    return `${message}.${sign('sha256', Buffer.from(message), signer).toString('base64url')}`;
  };
  const profiles = new Map();
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'ES256', use: 'sig' };
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input.url ?? input);
    assert.equal(url.origin, 'https://api.privy.io');
    if (url.pathname === `/v1/apps/${appId}/jwks.json`) return Response.json({ keys: [jwk] });
    const user = decodeURIComponent(url.pathname.slice('/v1/users/'.length));
    assert.equal(url.pathname.startsWith('/v1/users/'), true);
    const headers = new Headers(options?.headers ?? input.headers);
    assert.equal(headers.get('privy-app-id'), appId);
    assert.equal(headers.get('authorization'), 'Basic ' + Buffer.from(`${appId}:test-app-secret`).toString('base64'));
    const profile = profiles.get(user);
    return profile ? Response.json(profile) : Response.json({ error: 'Not found' }, { status: 404 });
  });
  const privyIdentity = createPrivyIdentity({ store, appId, appSecret: 'test-app-secret', monthlyLimit: 200, signupCreditMicros });
  const identity = createCustomerIdentity({ store, monthlyLimit: 100 });
  return {
    store, tokens, identity,
    privy: createCustomerAccount({ store, privyIdentity }),
    unconfigured: createCustomerAccount({ store }),
    profile(email, { id = sub, verifiedAt = 123 } = {}) {
      profiles.set(id, { id, is_guest: false, linked_accounts: [{ type: 'email', address: email, verified_at: verifiedAt }] });
    },
    linkedAccount(id, account) {
      profiles.set(id, { id, is_guest: false, linked_accounts: [{ verified_at: 123, ...account }] });
    },
  };
}

test('Privy exchange validates signed token claims and resolves the provider-owned email', async (t) => {
  const { store, tokens, privy, unconfigured, profile } = privyFixture(t);
  profile('owner@example.com', { verifiedAt: 0 });
  await assert.rejects(privy.signInWithPrivy({ accessToken: tokens() }), { code: 'PRIVY_VERIFIED_IDENTITY_REQUIRED' });
  profile('OWNER@example.com');
  for (const accessToken of [
    tokens({ aud: 'wrong-app' }),
    tokens({ iss: 'wrong-issuer' }),
    tokens({ exp: 100 }),
    tokens({ sid: undefined }),
    tokens({ iat: Math.floor(Date.now() / 1000) + 300 }),
  ]) {
    await assert.rejects(privy.signInWithPrivy({ accessToken }), { code: 'INVALID_PRIVY_SESSION' });
  }
  const first = await privy.signInWithPrivy({ accessToken: tokens(), email: 'ignored@example.com' });
  assert.equal(first.session.email, 'owner@example.com');
  assert.equal(first.session.authProvider, 'privy');
  assert.equal(unconfigured.session(cookie(first)), null);
  assert.equal(store.getCustomerSession(first.token, 'different-app'), null);
  assert.equal(privy.session(cookie(first)).id, first.session.id);
  assert.equal(store.authenticate(privy.authorizationFor(cookie(first))).id, first.session.id);

  profile('updated@example.com');
  const second = await privy.signInWithPrivy({ accessToken: tokens() }, undefined, cookie(first));
  assert.equal(second.session.id, first.session.id);
  assert.equal(privy.session(cookie(first)), null);
  privy.signOut(cookie(second));
  assert.equal(store.db.prepare('SELECT COUNT(*) as count FROM gateway_privy_sessions').get().count, 0);
});

test('legacy email collision requires proof of the previous password and keeps the ledger and integration keys', async (t) => {
  const { store, tokens, identity, privy, unconfigured, profile } = privyFixture(t, 1_000_000);
  const first = await identity.register({ email: 'owner@example.com', password, name: 'Existing workspace' });
  const key = store.createIntegrationKey(first.session.id);
  store.creditBalance(first.session.id, { reference: 'account credit', amountMicros: 5_000_000 });
  assert.equal(privy.session(cookie(first)), null);
  assert.equal(unconfigured.session(cookie(first)), null);
  assert.equal(store.getCustomerSession(first.token, null).id, first.session.id);

  profile('owner@example.com');
  const accessToken = tokens();
  await assert.rejects(privy.signInWithPrivy({ accessToken }), { code: 'PRIVY_LINK_REQUIRED' });
  await assert.rejects(privy.signInWithPrivy({ accessToken, legacyPassword: 'another valid-length passphrase' }),
    { code: 'INVALID_CUSTOMER_CREDENTIALS' });
  const migrated = await privy.signInWithPrivy({ accessToken, legacyPassword: password });
  assert.equal(migrated.session.id, first.session.id);
  assert.equal(migrated.session.name, 'Existing workspace');
  assert.equal(store.getBalance(first.session.id).availableMicros, 5_000_000);
  assert.equal(store.getSignupCredit(first.session.id), null);
  assert.equal(store.authenticate(`Bearer ${key.token}`).id, first.session.id);
  assert.equal(store.getCustomerSession(first.token), null);
  await assert.rejects(identity.signIn({ email: 'owner@example.com', password }), { code: 'INVALID_CUSTOMER_CREDENTIALS' });

  const otherId = 'did:privy:another-user';
  profile('owner@example.com', { id: otherId });
  await assert.rejects(privy.signInWithPrivy({ accessToken: tokens({ sub: otherId }) }), { code: 'PRIVY_ACCOUNT_CONFLICT' });
});

test('Privy social and wallet identities get app-scoped workspace sessions without an email', async (t) => {
  const { store, tokens, identity, privy, linkedAccount, profile } = privyFixture(t);
  const existing = await identity.register({ email: 'owner@example.com', password, name: 'Existing workspace' });
  const identities = {
    google: { type: 'google_oauth', subject: 'google-1', email: 'owner@example.com' },
    github: { type: 'github_oauth', subject: 'github-1', email: null },
    wallet: { type: 'wallet', chain_type: 'ethereum', address: '0x' + 'a'.repeat(40), connector_type: 'injected' },
  };
  const workspaces = new Set([existing.session.id]);
  for (const [method, account] of Object.entries(identities)) {
    const subject = `did:privy:${method}`;
    linkedAccount(subject, account);
    const accessToken = tokens({ sub: subject });
    await assert.rejects(privy.signInWithPrivy({ accessToken, legacyPassword: password }), { code: 'PRIVY_VERIFIED_EMAIL_REQUIRED' });
    const signedIn = await privy.signInWithPrivy({ accessToken });
    assert.equal(signedIn.session.email, undefined);
    assert.equal(signedIn.session.authProvider, 'privy');
    assert.equal(privy.session(cookie(signedIn)).email, undefined);
    assert.equal(store.authenticate(privy.authorizationFor(cookie(signedIn))).id, signedIn.session.id);
    assert.equal(workspaces.has(signedIn.session.id), false);
    workspaces.add(signedIn.session.id);
    profile(`${method}@example.com`, { id: subject });
    const returning = await privy.signInWithPrivy({ accessToken });
    assert.equal(returning.session.id, signedIn.session.id);
  }
});

test('the browser integration bundles from local dependencies and exports the sign-in client', async () => {
  const bundled = await buildPrivyBrowserModule();
  const mod = await import(`data:text/javascript;base64,${bundled.toString('base64')}`);
  assert.equal(typeof mod.createPrivySignIn, 'function');
});

test('eligible new workspaces receive one signup credit across simultaneous sign-ins', async (t) => {
  const { store, tokens, privy, profile } = privyFixture(t, 1_000_000);
  profile('owner@example.com');
  const accessToken = tokens();
  const [first, second] = await Promise.all([
    privy.signInWithPrivy({ accessToken }),
    privy.signInWithPrivy({ accessToken }),
  ]);
  const accountId = first.session.id;
  assert.equal(second.session.id, accountId);
  assert.equal(store.getBalance(accountId).availableMicros, 1_000_000);
  assert.equal(store.getSignupCredit(accountId).amountMicros, 1_000_000);
  assert.equal(privy.dashboard(privy.authorizationFor(cookie(second))).signupCredit.amountMicros, 1_000_000);
});
