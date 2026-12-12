import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCustomerIdentity } from '../src/customer-identity.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';

const START = new Date('2026-12-06T00:00:00.000Z');
const PASSWORD = 'a portable workspace passphrase';

function registeredAccount(store, email = 'one@example.com') {
  return store.createRegisteredAccount({ name: 'Workspace', email, passwordHash: 'fixture', monthlyLimit: 100 });
}

function testStore(t) {
  let now = START;
  const store = new GatewayStore(':memory:', { now: () => now });
  t.after(() => store.close());
  return { store, advance: (ms) => { now = new Date(now.getTime() + ms); } };
}

function quote(store, keyId, id, authorization) {
  return store.createQuote({
    id, keyId, authorization, toolId: 'cn.solana.batch_prices', inputHash: 'fixture',
    maxProviderCalls: 1, maxCostMicros: 500, priceMicros: 400, pricingVersion: 'test',
    expiresAt: new Date(store.now().getTime() + 1000).toISOString(), plan: { toolVersion: 'test' },
  });
}

test('registered customers sign in by email with salted passwords and persistent, replaceable session hashes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-identity-'));
  const path = join(directory, 'gateway.sqlite');
  let store = new GatewayStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  let identity = createCustomerIdentity({ store, monthlyLimit: 100 });
  await assert.rejects(identity.register({ email: 'one@example.com', password: 'short' }), { code: 'INVALID_ARGUMENT' });
  const primary = await identity.register({ email: 'One+test@Example.com', password: PASSWORD, name: 'My work' });
  const secondary = await identity.register({ email: 'two@example.com', password: PASSWORD });
  assert.equal(primary.session.email, 'one+test@example.com');
  assert.equal(primary.session.name, 'My work');
  assert.equal(secondary.session.name, 'Personal workspace');
  const rows = store.db.prepare('SELECT password_hash AS hash FROM gateway_accounts ORDER BY email').all();
  assert.match(rows[0].hash, /^scrypt-1\$[\w-]{22}\$[\w-]{43}$/);
  assert.notEqual(rows[0].hash, rows[1].hash);
  assert.ok(rows.every(({ hash }) => !hash.includes(PASSWORD)));
  await assert.rejects(identity.register({ email: 'ONE+TEST@example.com', password: PASSWORD }), { code: 'ACCOUNT_ALREADY_EXISTS' });
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM gateway_keys').get().total, 2);
  assert.ok(!store.db.prepare('SELECT token_hash FROM gateway_customer_sessions WHERE token_hash = ?').get(primary.token));

  store.close();
  store = new GatewayStore(path);
  identity = createCustomerIdentity({ store, monthlyLimit: 100 });
  assert.deepEqual(store.getCustomerSession(primary.token), primary.session);
  for (const input of [
    { email: 'one+test@example.com', password: 'a different workspace passphrase' },
    { email: 'unknown@example.com', password: PASSWORD },
  ]) {
    await assert.rejects(identity.signIn(input), { code: 'INVALID_CUSTOMER_CREDENTIALS', status: 401 });
  }
  const next = await identity.signIn({ email: ' ONE+test@EXAMPLE.com ', password: PASSWORD }, { replacesToken: primary.token });
  assert.equal(next.session.id, primary.session.id);
  assert.notEqual(next.token, primary.token);
  assert.equal(store.getCustomerSession(primary.token), null);
  assert.equal(store.getCustomerSession(secondary.token).id, secondary.session.id);
});

test('integration keys share the registered ledger and cannot become management sessions', (t) => {
  const { store, advance } = testStore(t);
  const owner = registeredAccount(store);
  const other = registeredAccount(store, 'two@example.com');
  const ownerId = owner.session.id;
  const dashboard = store.authorizeCustomerSession(owner.token);
  assert.deepEqual(store.authenticateCredential(dashboard), { id: ownerId, accountId: ownerId, name: 'Workspace', monthlyLimit: 100 });
  assert.throws(() => quote(store, ownerId, 'before-key', dashboard), { code: 'INTEGRATION_KEY_REQUIRED' });
  const expiring = store.createIntegrationKey(ownerId, { label: 'first key', expiresInDays: 1 });
  const current = store.createIntegrationKey(ownerId);
  const firstBearer = `Bearer ${expiring.token}`;
  const currentBearer = `Bearer ${current.token}`;
  assert.equal(store.authenticateCredential(firstBearer).integrationKeyId, expiring.id);
  assert.equal(store.authenticateCredential(currentBearer).accountId, ownerId);
  assert.throws(() => store.createCustomerSession(firstBearer), { code: 'INVALID_GATEWAY_KEY' });
  assert.equal(store.revokeIntegrationKey(other.session.id, expiring.id), false);
  assert.deepEqual(store.listIntegrationKeys(other.session.id), []);
  assert.ok(store.listIntegrationKeys(ownerId).every((key) => key.lastUsedAt === START.toISOString() && !Object.hasOwn(key, 'token')));
  assert.ok(!store.db.prepare('SELECT 1 FROM gateway_integration_keys WHERE token_hash = ?').get(expiring.token));

  assert.throws(() => quote(store, ownerId, 'before-funding', firstBearer), { code: 'INSUFFICIENT_BALANCE' });
  store.creditBalance(ownerId, { amountMicros: 1000, reference: 'top-up-1' });
  const terms = quote(store, ownerId, 'funded', firstBearer);
  assert.equal(store.revokeIntegrationKey(ownerId, expiring.id), true);
  const runRequest = { keyId: ownerId, quoteId: terms.id, inputHash: terms.inputHash, idempotencyKey: 'once' };
  assert.throws(() => store.beginPaidRun({ ...runRequest, authorization: firstBearer }), { code: 'INVALID_GATEWAY_KEY' });
  assert.throws(() => store.beginPaidRun({ ...runRequest, authorization: store.authorizeCustomerSession(other.token) }), { code: 'INVALID_GATEWAY_KEY' });
  const { run } = store.beginPaidRun({ ...runRequest, authorization: currentBearer });
  store.finishPaidRun({ keyId: ownerId, runId: run.id, status: 'complete', chargedMicros: 400, httpStatus: 200 });
  assert.equal(store.getBalance(ownerId).availableMicros, 600);
  assert.equal(store.getPaidRun(other.session.id, run.id), null);
  assert.equal(store.getCustomerSession(owner.token).id, ownerId);
  const next = store.createIntegrationKey(ownerId, { expiresInDays: 1 });
  advance(86_400_000);
  assert.throws(() => store.authenticate(`Bearer ${next.token}`), { code: 'INVALID_GATEWAY_KEY' });
  assert.equal(store.authenticate(currentBearer).id, ownerId);
});

test('retiring quotes frees account capacity and preserves completed runs', (t) => {
  const { store, advance } = testStore(t);
  const { token, session } = registeredAccount(store);
  const authorization = store.authorizeCustomerSession(token);
  store.createIntegrationKey(session.id);
  store.creditBalance(session.id, { amountMicros: 10_000, reference: 'top-up-1' });
  for (let i = 0; i < 50; i += 1) quote(store, session.id, `quote-${i}`, authorization);
  assert.throws(() => quote(store, session.id, 'overflow', authorization), { code: 'CUSTOMER_QUOTE_LIMIT' });
  const { run } = store.beginPaidRun({ keyId: session.id, quoteId: 'quote-0', inputHash: 'fixture', idempotencyKey: 'once', authorization });
  quote(store, session.id, 'overflow', authorization);
  advance(1_000);
  quote(store, session.id, 'fresh', authorization);
  assert.equal(store.getQuote(session.id, 'quote-1'), null);
  assert.equal(store.getQuote(session.id, 'overflow'), null);
  assert.deepEqual(store.getQuote(session.id, 'quote-0').plan, { toolVersion: 'test' });
  assert.equal(store.getPaidRun(session.id, run.id).quoteId, 'quote-0');
});

test('account attempt buckets are shared by independent store connections and expire', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-auth-'));
  let now = START;
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path, { now: () => now });
  const other = new GatewayStore(path, { now: () => now });
  t.after(() => { store.close(); other.close(); rmSync(directory, { recursive: true, force: true }); });
  const bucket = [{ subject: 'sign-in/email/one@example.com', limit: 2 }];
  assert.equal(store.consumeAuthAttempts(bucket), true);
  assert.equal(other.consumeAuthAttempts(bucket), true);
  assert.equal(store.consumeAuthAttempts(bucket), false);
  now = new Date(START.getTime() + 15 * 60_000);
  assert.equal(store.consumeAuthAttempts(bucket), true);
});
