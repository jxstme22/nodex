import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { createAttestor, persistRunAttestation, verifyAttestation } from '../src/attestations.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';

const START = '2026-12-06T00:00:00.000Z';

function ledger(t) {
  let now = new Date(START);
  const store = new GatewayStore(':memory:', { now: () => now });
  t.after(() => store.close());
  return { store, advance: (ms) => { now = new Date(now.getTime() + ms); } };
}

function quote(store, keyId, overrides = {}) {
  return store.createQuote({
    id: 'quote-1', keyId, toolId: 'cn.solana.batch_prices', inputHash: 'a'.repeat(64),
    maxProviderCalls: 2, maxCostMicros: 500, priceMicros: 400, pricingVersion: 'test-1',
    expiresAt: new Date(Date.now() + 60_000).toISOString(), ...overrides,
  });
}

function begin(store, record, overrides = {}) {
  return store.beginPaidRun({ keyId: record.keyId, quoteId: record.id, inputHash: record.inputHash, idempotencyKey: 'request-1', ...overrides });
}

test('credits are idempotent and balance holds settle exactly once from the quoted maximum', (t) => {
  const { store, advance } = ledger(t);
  const key = store.createKey({ name: 'Funded', monthlyLimit: 10 });
  const other = store.createKey({ name: 'Unfunded', monthlyLimit: 10 });
  const terms = quote(store, key.id, { expiresAt: '2026-12-06T00:00:30.000Z' });
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 0, reservedMicros: 0 });
  assert.throws(() => begin(store, terms), { status: 402, code: 'INSUFFICIENT_BALANCE' });
  assert.equal(store.listPaidRuns(key.id).length, 0);
  const credit = { amountMicros: 1_000, reference: 'payment-1' };
  assert.equal(store.creditBalance(key.id, credit).applied, true);
  assert.equal(store.creditBalance(key.id, credit).applied, false);
  assert.throws(() => store.creditBalance(other.id, credit), { code: 'CREDIT_REFERENCE_CONFLICT' });
  assert.throws(() => store.creditBalance(key.id, { ...credit, amountMicros: 1 }), { code: 'CREDIT_REFERENCE_CONFLICT' });
  assert.equal(store.getQuote(other.id, terms.id), null);
  assert.throws(() => begin(store, terms, { keyId: other.id }), { code: 'QUOTE_NOT_FOUND' });
  assert.throws(() => begin(store, terms, { inputHash: 'changed' }), { code: 'QUOTE_INPUT_MISMATCH' });

  const { run, replayed } = begin(store, terms);
  assert.equal(replayed, false);
  assert.equal(run.status, 'running');
  assert.equal(run.pricingVersion, 'test-1');
  assert.deepEqual(begin(store, terms), { run, replayed: true });
  assert.throws(() => begin(store, terms, { inputHash: 'changed' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => begin(store, terms, { idempotencyKey: 'different-attempt' }), { code: 'QUOTE_CONSUMED' });
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 500, reservedMicros: 500 });
  assert.throws(() => store.finishPaidRun({ keyId: key.id, runId: run.id, status: 'complete', chargedMicros: 501, httpStatus: 200 }), {
    code: 'CHARGE_EXCEEDS_QUOTE',
  });

  const settlement = { keyId: key.id, runId: run.id, status: 'complete', chargedMicros: 400, httpStatus: 200, result: { data: [23] } };
  const completed = store.finishPaidRun(settlement);
  assert.deepEqual(store.finishPaidRun({ ...settlement, chargedMicros: 500 }), completed);
  assert.equal(completed.chargedMicros, 400);
  assert.deepEqual(completed.result, { data: [23] });
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 600, reservedMicros: 0 });
  assert.equal(store.getPaidRun(other.id, run.id), null);
  assert.deepEqual(store.listPaidRuns(other.id), []);
  assert.ok(!Object.hasOwn(store.listPaidRuns(key.id)[0], 'result'));
  advance(31_000);
  assert.deepEqual(begin(store, terms), { run: completed, replayed: true });
  const events = store.db.prepare(`
    SELECT kind, available_delta_micros AS available, reserved_delta_micros AS reserved
    FROM gateway_balance_events ORDER BY id
  `).all().map((item) => ({ ...item }));
  assert.deepEqual(events, [
    { kind: 'credit', available: 1_000, reserved: 0 },
    { kind: 'reserve', available: -500, reserved: 500 },
    { kind: 'settle', available: 100, reserved: -500 },
  ]);
});

test('settlement rolls back the ledger if persisting the signed receipt fails', (t) => {
  const { store } = ledger(t);
  const key = store.createKey({ name: 'Receipt fixture', monthlyLimit: 10 });
  const terms = quote(store, key.id);
  store.creditBalance(key.id, { amountMicros: 1_000, reference: 'receipt-credit' });
  const { run } = begin(store, terms);
  const result = { data: [23] };
  const settlement = { keyId: key.id, runId: run.id, status: 'complete', chargedMicros: 400, httpStatus: 200, result };
  assert.throws(() => store.finishPaidRun({ ...settlement, persistReceipt: () => { throw new Error('signing unavailable'); } }), /signing unavailable/);
  assert.equal(store.getPaidRun(key.id, run.id).status, 'running');
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 500, reservedMicros: 500 });
  const attestor = createAttestor();
  let signed;
  store.finishPaidRun({ ...settlement, persistReceipt: (completed) => { signed = persistRunAttestation(store, attestor, key.id, completed, terms); } });
  assert.deepEqual(verifyAttestation(signed, attestor.publicKeys().keys, result), { valid: true, resultMatches: true });
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 600, reservedMicros: 0 });
});

test('expired and revoked quotes cannot start, and oversized terminal results retain a receipt', (t) => {
  const { store, advance } = ledger(t);
  const key = store.createKey({ name: 'Paid', monthlyLimit: 10 });
  store.creditBalance(key.id, { amountMicros: 1_000, reference: 'payment-1' });
  const expiring = quote(store, key.id, { expiresAt: '2026-12-06T00:00:01.000Z' });
  advance(1_000);
  assert.throws(() => begin(store, expiring), { code: 'QUOTE_EXPIRED' });
  const terms = quote(store, key.id, { id: 'quote-2', expiresAt: '2026-12-06T00:00:03.000Z' });
  const { run } = begin(store, terms);
  const result = store.finishPaidRun({
    keyId: key.id, runId: run.id, status: 'partial', httpStatus: 200, chargedMicros: 100,
    result: { large: 'x'.repeat(1024 * 1024) },
  });
  assert.equal(result.resultOmitted, true);
  assert.equal(result.result, null);
  assert.equal(store.getBalance(key.id).availableMicros, 900);
  assert.equal(store.revokeKey(key.id), true);
  assert.throws(() => quote(store, key.id, { id: 'quote-3', expiresAt: '2026-12-06T00:00:03.000Z' }), { code: 'INVALID_GATEWAY_KEY' });
  assert.throws(() => begin(store, terms), { code: 'INVALID_GATEWAY_KEY' });
});

test('expired run payloads are withheld and purged without losing the receipt or debit', (t) => {
  let now = new Date(START);
  const store = new GatewayStore(':memory:', { now: () => now, resultTtlSeconds: 60 });
  t.after(() => store.close());
  const key = store.createKey({ name: 'Receipt retention', monthlyLimit: 10 });
  store.creditBalance(key.id, { amountMicros: 800, reference: 'ttl-payment' });
  const terms = quote(store, key.id, { expiresAt: '2026-12-06T00:00:10.000Z' });
  const { run } = begin(store, terms);
  const completed = store.finishPaidRun({ keyId: key.id, runId: run.id, status: 'complete', chargedMicros: 400, httpStatus: 200, result: { data: [23] } });
  assert.deepEqual(completed.result, { data: [23] });
  now = new Date(now.getTime() + 60_000);
  assert.equal(store.getPaidRun(key.id, run.id).result, null);
  assert.equal(store.purgeExpiredResults(), 1);
  assert.equal(store.purgeExpiredResults(), 0);
  const replay = begin(store, terms);
  assert.equal(replay.replayed, true);
  assert.equal(replay.run.resultOmitted, true);
  assert.equal(replay.run.chargedMicros, 400);
  assert.equal(store.getBalance(key.id).availableMicros, 400);
});

test('provider caps and explicit recovery close interrupted runs without rerunning or billing', (t) => {
  const { store, advance } = ledger(t);
  const key = store.createKey({ name: 'Recovery', monthlyLimit: 10 });
  const other = store.createKey({ name: 'Other', monthlyLimit: 10 });
  store.creditBalance(key.id, { amountMicros: 500, reference: 'payment-1' });
  const terms = quote(store, key.id, { maxProviderCalls: 1, expiresAt: '2026-12-06T00:00:01.000Z' });
  const { run } = begin(store, terms);
  const args = { keyId: key.id, runId: run.id, provider: 'coingecko', operation: terms.toolId };
  assert.throws(() => store.reserveCall({ ...args, keyId: other.id }), { code: 'RUN_NOT_ACTIVE' });
  const callId = store.reserveCall(args);
  assert.throws(() => store.reserveCall(args), { code: 'RUN_CALL_LIMIT_EXCEEDED' });
  assert.deepEqual(store.getRunAttempts(other.id, run.id), []);
  assert.deepEqual(store.getRunAttempts(key.id, run.id), [
    { provider: 'coingecko', operation: terms.toolId, status: 'pending', attemptedAt: START },
  ]);
  assert.throws(() => store.recoverPaidRun({ keyId: key.id, runId: run.id }), { code: 'RUN_RECOVERY_TOO_EARLY' });
  advance(5 * 60_000);
  const recovered = store.recoverPaidRun({ keyId: key.id, runId: run.id });
  assert.equal(recovered.status, 'abandoned');
  assert.equal(recovered.chargedMicros, 0);
  assert.equal(recovered.result.error.code, 'RUN_ABANDONED');
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 500, reservedMicros: 0 });
  assert.throws(() => store.reserveCall(args), { code: 'RUN_NOT_ACTIVE' });
  assert.equal(store.finishCall(callId, { status: 'failed' }), true);
  assert.deepEqual(store.finishPaidRun({ keyId: key.id, runId: run.id, status: 'failed', chargedMicros: 500, httpStatus: 502 }), recovered);
  assert.deepEqual(begin(store, terms), { run: recovered, replayed: true });
});

test('SQLite writers cannot reserve the same remaining funds for different quotes', { timeout: 12_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-ledger-'));
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const key = store.createKey({ name: 'Concurrent', monthlyLimit: 10 });
  store.creditBalance(key.id, { amountMicros: 500, reference: 'payment-1' });
  const storeUrl = new URL('../src/gateway-store.mjs', import.meta.url).href;
  const terms = [quote(store, key.id), quote(store, key.id, { id: 'quote-2' })];
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.storeUrl).then(({ GatewayStore }) => {
      const store = new GatewayStore(workerData.path);
      parentPort.once('message', () => {
        try {
          store.beginPaidRun(workerData.input);
          parentPort.postMessage('reserved');
        } catch (error) {
          parentPort.postMessage(error.code);
        } finally {
          store.close();
        }
      });
      parentPort.postMessage('ready');
    });
  `;
  const workers = terms.map((item) => new Worker(workerCode, {
    eval: true,
    workerData: { path, storeUrl, input: { keyId: key.id, quoteId: item.id, inputHash: item.inputHash, idempotencyKey: item.id } },
  }));
  t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
  assert.deepEqual((await Promise.all(workers.map((worker) => once(worker, 'message')))).flat(), ['ready', 'ready']);
  const responses = Promise.all(workers.map((worker) => once(worker, 'message')));
  for (const worker of workers) worker.postMessage('run');
  assert.deepEqual((await responses).flat().sort(), ['INSUFFICIENT_BALANCE', 'reserved']);
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 0, reservedMicros: 500 });
  assert.equal(store.listPaidRuns(key.id).length, 1);
});
