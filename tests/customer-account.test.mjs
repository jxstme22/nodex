import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCustomerAccount, CUSTOMER_SESSION_COOKIE, CUSTOMER_SESSION_MAX_AGE } from '../src/customer-account.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse } from '../src/pay-per-use.mjs';

const bearer = (token) => `Bearer ${token}`;
const cookie = (token) => `${CUSTOMER_SESSION_COOKIE}=${token}`;
const appId = 'session-fixture-app';
const makeAccount = (store) => createCustomerAccount({ store, privyIdentity: { appId } });
const sessionFor = (store, name, replacesToken) => (
  store.createPrivySession({ appId, subject: `did:privy:${name}`, email: `${name}@example.test`, monthlyLimit: 500 }, replacesToken)
);

test('customer sessions retain separate random credentials as hashes across a store restart', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-customer-sessions-'));
  const path = join(directory, 'gateway.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const now = () => new Date('2026-12-06T12:00:00.000Z');
  let store = new GatewayStore(path, { now });
  t.after(() => store?.close());
  const account = makeAccount(store);
  const first = sessionFor(store, 'customer');
  const second = sessionFor(store, 'customer');
  const { id, name, monthlyLimit } = first.session;
  const integrationKey = store.createIntegrationKey(id, { label: 'Separate API credentials' });
  assert.match(first.token, /^cns_[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(first.token, second.token);
  assert.deepEqual(first.session, {
    id, name, monthlyLimit, email: 'customer@example.test', expiresAt: '2026-12-13T12:00:00.000Z', authProvider: 'privy',
  });
  const rows = store.db.prepare('SELECT token_hash FROM gateway_customer_sessions').all();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.match(row.token_hash, /^[a-f0-9]{64}$/);
    assert.notEqual(row.token_hash, first.token);
    assert.notEqual(row.token_hash, second.token);
  }
  const previousProof = account.authorizationFor(cookie(first.token));
  store.close();
  store = null;
  store = new GatewayStore(path, { now });
  const restarted = makeAccount(store);
  assert.deepEqual(restarted.session(`unrelated=1; ${cookie(first.token)}`), first.session);
  assert.deepEqual(restarted.session(cookie(second.token)), second.session);
  assert.throws(() => store.authenticate(previousProof), { code: 'INVALID_GATEWAY_KEY' });
  assert.throws(() => store.authenticate(bearer(first.token)), { code: 'INVALID_GATEWAY_KEY' });
  const proof = restarted.authorizationFor(cookie(first.token));
  assert.deepEqual(store.authenticate(proof), { id, name, monthlyLimit });
  assert.throws(() => store.authenticate({ ...proof }), { code: 'INVALID_GATEWAY_KEY' });
  assert.equal(restarted.authorizationFor(`${cookie(first.token)}; ${cookie(second.token)}`), undefined);
  assert.equal(restarted.session(cookie(integrationKey.token)), null);
});

test('sign-out, replacement, expiry and key revocation invalidate the right sessions', (t) => {
  let clock = new Date('2026-12-06T12:00:00.000Z');
  const store = new GatewayStore(':memory:', { now: () => clock });
  t.after(() => store.close());
  const account = makeAccount(store);
  const first = sessionFor(store, 'main');
  const independent = sessionFor(store, 'main');
  const otherSession = sessionFor(store, 'other');
  const proof = account.authorizationFor(cookie(first.token));
  assert.ok(account.session(cookie(first.token)));
  const replacement = sessionFor(store, 'main', first.token);
  assert.equal(account.session(cookie(first.token)), null);
  assert.throws(() => store.authenticate(proof), { code: 'INVALID_CUSTOMER_SESSION' });
  assert.ok(account.session(cookie(independent.token)));
  assert.ok(account.session(cookie(otherSession.token)));

  account.signOut(cookie(replacement.token));
  account.signOut(cookie(replacement.token));
  assert.equal(account.session(cookie(replacement.token)), null);
  const independentProof = account.authorizationFor(cookie(independent.token));
  store.revokeKey(first.session.id);
  assert.throws(() => store.authenticate(independentProof), { code: 'INVALID_CUSTOMER_SESSION' });
  assert.equal(account.session(cookie(independent.token)), null);
  assert.throws(() => sessionFor(store, 'main'), { code: 'INVALID_CUSTOMER_SESSION' });
  const otherProof = account.authorizationFor(cookie(otherSession.token));
  clock = new Date(clock.getTime() + CUSTOMER_SESSION_MAX_AGE * 1_000);
  assert.equal(account.session(cookie(otherSession.token)), null);
  assert.throws(() => store.authenticate(otherProof), { code: 'INVALID_CUSTOMER_SESSION' });
  sessionFor(store, 'other');
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM gateway_customer_sessions').get().count, 1);
});

test('dashboard usage shows UTC calls and settled spend without another customer’s history', (t) => {
  let clock = new Date('2026-11-13T12:00:00.000Z');
  const store = new GatewayStore(':memory:', { now: () => clock });
  t.after(() => store.close());
  const first = sessionFor(store, 'primary');
  const primary = first.session;
  const other = sessionFor(store, 'other').session;
  store.createIntegrationKey(primary.id, { label: 'Primary integration' });
  store.createIntegrationKey(other.id, { label: 'Other integration' });
  store.creditBalance(primary.id, { amountMicros: 1_000, reference: 'primary-credit' });
  store.creditBalance(other.id, { amountMicros: 2_000, reference: 'other-credit' });
  const attempt = (keyId, runId, status) => {
    const id = store.reserveCall({ keyId, runId, operation: 'cg.onchain.token_price', provider: 'coingecko' });
    if (status !== 'pending') store.finishCall(id, { status });
  };
  const beginRun = (keyId, quoteId) => {
    const inputHash = 'a'.repeat(64);
    store.createQuote({ id: quoteId, keyId, inputHash, toolId: 'cg.onchain.token_price', maxProviderCalls: 2, maxCostMicros: 500,
      priceMicros: 500, pricingVersion: 'test', expiresAt: new Date(clock.getTime() + 60_000).toISOString() });
    return store.beginPaidRun({ keyId, quoteId, inputHash, idempotencyKey: quoteId }).run;
  };

  attempt(primary.id, 'past-window', 'success');
  clock = new Date('2026-11-30T23:59:59.999Z');
  attempt(primary.id, 'before-first-day', 'success');
  clock = new Date('2026-12-01T00:00:00.000Z');
  attempt(primary.id, 'first-day', 'success');
  clock = new Date('2026-12-04T23:59:00.000Z');
  const primaryRun = beginRun(primary.id, 'primary-quote');
  attempt(primary.id, primaryRun.id, 'success');
  attempt(primary.id, primaryRun.id, 'failed');
  clock = new Date('2026-12-05T00:00:00.000Z');
  store.finishPaidRun({ keyId: primary.id, runId: primaryRun.id, status: 'partial', chargedMicros: 275, httpStatus: 200, result: { result: 'primary result' } });
  const otherRun = beginRun(other.id, 'other-quote');
  attempt(other.id, otherRun.id, 'success');
  store.finishPaidRun({ keyId: other.id, runId: otherRun.id, status: 'complete', chargedMicros: 500, httpStatus: 200, result: { result: 'other result' } });
  clock = new Date('2026-12-07T12:43:00.000Z');
  attempt(primary.id, 'current', 'pending');

  const account = makeAccount(store);
  const currentSession = sessionFor(store, 'primary');
  const proof = account.authorizationFor(cookie(currentSession.token));
  const { balance, usage, activity } = account.dashboard(proof);
  assert.deepEqual(balance, { availableMicros: 725, reservedMicros: 0, currency: 'USD' });
  assert.equal(usage.used, 4);
  assert.equal(usage.limit, 500);
  assert.deepEqual(activity.window, { days: 7, from: '2026-12-01T00:00:00.000Z', to: '2026-12-07T12:43:00.000Z', timeZone: 'UTC' });
  assert.equal(activity.daily.length, 7);
  assert.equal(activity.daily[1].attemptedProviderCalls, 0);
  assert.deepEqual(activity.totals, { attemptedProviderCalls: 4, successfulProviderCalls: 2, failedProviderCalls: 1, pendingProviderCalls: 1, runs: 1, chargedMicros: 275 });
  assert.equal(activity.daily[3].attemptedProviderCalls, 2);
  assert.equal(activity.daily[3].chargedMicros, 0);
  assert.equal(activity.daily[4].chargedMicros, 275);
  assert.deepEqual(activity.recentRuns, [{ id: primaryRun.id, toolId: 'cg.onchain.token_price', startedAt: '2026-12-04T23:59:00.000Z',
    finishedAt: '2026-12-05T00:00:00.000Z', status: 'partial', chargedMicros: 275, attemptedProviderCalls: 2 }]);
  const fullMonth = account.dashboard(proof, { days: 30 }).activity;
  assert.equal(fullMonth.daily.length, 30);
  assert.equal(fullMonth.totals.attemptedProviderCalls, 6);
  assert.equal(fullMonth.totals.chargedMicros, 275);
  assert.throws(() => account.dashboard(proof, { days: 90 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => account.dashboard(), { code: 'INVALID_GATEWAY_KEY' });
  const writer = store.createIntegrationKey(primary.id, { label: 'Execute only', kind: 'agent', scopes: ['playbooks:run'] });
  assert.throws(() => account.dashboard(`Bearer ${writer.token}`), { code: 'INSUFFICIENT_SCOPE' });
  const billing = createPayPerUse({ store, gateway: { access: {} }, rateCard: { version: 'test', prices: new Map() } });
  assert.equal(billing.getRun(proof, primaryRun.id).result.result, 'primary result');
  assert.throws(() => billing.getRun(proof, otherRun.id), { code: 'RUN_NOT_FOUND' });
});
