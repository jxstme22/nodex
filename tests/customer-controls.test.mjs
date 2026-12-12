import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { getCustomerBudgets, setCustomerBudgets } from '../src/customer-controls.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';

const START = '2026-12-06T23:59:58.000Z';

function ledger(t, path = ':memory:') {
  let now = new Date(START);
  const store = new GatewayStore(path, { now: () => now });
  t.after(() => store.close());
  return { store, setNow: (value) => { now = new Date(value); } };
}

function account(store, name) {
  const { session } = store.createRegisteredAccount({
    name, email: `${name.toLowerCase()}@example.test`, passwordHash: 'fixture-only', monthlyLimit: 100,
  });
  store.createIntegrationKey(session.id, { label: 'Test integration' });
  store.creditBalance(session.id, { amountMicros: 1_000, reference: `credit-${session.id}` });
  return session.id;
}

function quote(store, keyId, id, maxCostMicros = 500) {
  return store.createQuote({
    id, keyId, toolId: 'cg.onchain.token_price', inputHash: id, maxProviderCalls: 1,
    maxCostMicros, priceMicros: maxCostMicros, pricingVersion: 'test-1',
    expiresAt: new Date(store.now().getTime() + 60_000).toISOString(),
  });
}

function reservation({ id, keyId, inputHash }) {
  return { keyId, quoteId: id, inputHash, idempotencyKey: id };
}

test('account budgets accept only whole micros or unlimited, with no effect on other accounts', (t) => {
  const { store } = ledger(t);
  const keyId = account(store, 'Buyer');
  const otherKeyId = account(store, 'Other');
  const unlimited = { dailyLimitMicros: null, perCallLimitMicros: null };
  assert.deepEqual(getCustomerBudgets(store, keyId), {
    ...unlimited,
    day: {
      timeZone: 'UTC', startsAt: '2026-12-06T00:00:00.000Z', resetsAt: '2026-12-07T00:00:00.000Z',
      spentMicros: 0, heldMicros: 0, remainingMicros: null,
    },
  });
  for (const invalid of [null, [], { dailyLimitMicros: 0 }, { ...unlimited, keyId: otherKeyId },
    { ...unlimited, dailyLimitMicros: '500' }, { ...unlimited, perCallLimitMicros: -1 },
    { ...unlimited, dailyLimitMicros: 0.1 }, { ...unlimited, perCallLimitMicros: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => setCustomerBudgets(store, keyId, invalid), { code: 'INVALID_ARGUMENT', status: 400 });
  }
  assert.equal(setCustomerBudgets(store, keyId, { dailyLimitMicros: null, perCallLimitMicros: 100 }).perCallLimitMicros, 100);
  const blocked = reservation(quote(store, keyId, 'blocked'));
  assert.throws(() => store.beginPaidRun(blocked), { code: 'PER_CALL_BUDGET_EXCEEDED', status: 409 });
  assert.equal(store.getBalance(keyId).reservedMicros, 0);
  assert.equal(store.listPaidRuns(keyId).length, 0);
  assert.equal(store.beginPaidRun(reservation(quote(store, otherKeyId, 'other'))).run.status, 'running');

  setCustomerBudgets(store, keyId, { dailyLimitMicros: 0, perCallLimitMicros: null });
  assert.throws(() => store.beginPaidRun(blocked), { code: 'DAILY_BUDGET_EXCEEDED', status: 409 });
  assert.equal(store.beginPaidRun(reservation(quote(store, keyId, 'free', 0))).run.status, 'running');
  setCustomerBudgets(store, keyId, unlimited);
  assert.equal(store.beginPaidRun(blocked).run.status, 'running');
});

test('quoted holds and settled charges share the start day, and retries preserve their original reservation', (t) => {
  const { store, setNow } = ledger(t);
  const keyId = account(store, 'First');
  const limits = { dailyLimitMicros: 500, perCallLimitMicros: 500 };
  setCustomerBudgets(store, keyId, limits);
  const first = reservation(quote(store, keyId, 'first'));
  const { run } = store.beginPaidRun(first);
  assert.equal(getCustomerBudgets(store, keyId).day.heldMicros, 500);
  assert.equal(getCustomerBudgets(store, keyId).day.remainingMicros, 0);
  const retry = reservation(quote(store, keyId, 'retry', 100));
  assert.throws(() => store.beginPaidRun(retry), { code: 'DAILY_BUDGET_EXCEEDED' });
  const settle = (runId) => store.finishPaidRun({ keyId, runId, status: 'complete', chargedMicros: 75, httpStatus: 200 });
  settle(run.id);
  assert.equal(getCustomerBudgets(store, keyId).day.spentMicros, 75);
  assert.equal(getCustomerBudgets(store, keyId).day.heldMicros, 0);
  assert.equal(getCustomerBudgets(store, keyId).day.remainingMicros, 425);
  const retried = store.beginPaidRun(retry);
  assert.equal(retried.run.status, 'running');
  setCustomerBudgets(store, keyId, { dailyLimitMicros: 0, perCallLimitMicros: 0 });
  assert.equal(store.beginPaidRun(retry).replayed, true);
  setCustomerBudgets(store, keyId, limits);

  setNow('2026-12-07T00:00:00.000Z');
  assert.equal(getCustomerBudgets(store, keyId).day.remainingMicros, 500);
  settle(retried.run.id);
  assert.equal(getCustomerBudgets(store, keyId).day.spentMicros, 0);
  assert.equal(store.beginPaidRun(reservation(quote(store, keyId, 'tomorrow'))).run.status, 'running');
  assert.equal(getCustomerBudgets(store, keyId).day.remainingMicros, 0);
});

test('concurrent SQLite connections cannot admit different runs against the same remaining daily limit', { timeout: 12_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-budgets-'));
  const path = join(directory, 'gateway.sqlite');
  const { store } = ledger(t, path);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const keyId = account(store, 'Concurrent');
  setCustomerBudgets(store, keyId, { dailyLimitMicros: 500, perCallLimitMicros: null });
  const storeUrl = new URL('../src/gateway-store.mjs', import.meta.url).href;
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.storeUrl).then(({ GatewayStore }) => {
      const store = new GatewayStore(workerData.path, { now: () => new Date(workerData.now) });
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
  const workers = ['first', 'second'].map((id) => new Worker(workerCode, {
    eval: true,
    workerData: { path, storeUrl, now: START, input: reservation(quote(store, keyId, id)) },
  }));
  t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
  assert.deepEqual((await Promise.all(workers.map((worker) => once(worker, 'message')))).flat(), ['ready', 'ready']);
  const responses = Promise.all(workers.map((worker) => once(worker, 'message')));
  for (const worker of workers) worker.postMessage('run');
  assert.deepEqual((await responses).flat().sort(), ['DAILY_BUDGET_EXCEEDED', 'reserved']);
  assert.equal(store.getBalance(keyId).availableMicros, 500);
  assert.equal(getCustomerBudgets(store, keyId).day.remainingMicros, 0);
  assert.equal(store.listPaidRuns(keyId).length, 1);
});
