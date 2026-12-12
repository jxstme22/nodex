import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { GatewayStore } from '../src/gateway-store.mjs';

function tempPath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-usage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'gateway.sqlite');
}

test('gateway persists hashed keys, isolates usage, and honors revocation after reopen', (t) => {
  const path = tempPath(t);
  const store = new GatewayStore(path);
  const primary = store.createKey({ name: 'Primary', monthlyLimit: 2 });
  const other = store.createKey({ name: 'Other', monthlyLimit: 1 });
  const stored = store.db.prepare('SELECT token_hash FROM gateway_keys WHERE id = ?').get(primary.id);
  assert.match(stored.token_hash, /^[a-f0-9]{64}$/);
  assert.notEqual(stored.token_hash, primary.token);
  const reserve = (provider) => store.reserveCall({ keyId: primary.id, provider, operation: 'token.profile', runId: 'run-1' });
  const failed = reserve('coingecko');
  assert.equal(store.finishCall(failed, { status: 'failed' }), true);
  assert.equal(store.finishCall(failed, { status: 'success' }), false);
  const pending = reserve('solana');
  assert.throws(() => reserve('solana'), { status: 429, code: 'GATEWAY_QUOTA_EXCEEDED' });
  assert.equal(store.usage(other.id).used, 0);
  assert.equal(store.revokeKey(other.id), true);
  store.close();

  const reopened = new GatewayStore(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.authenticate(`Bearer ${primary.token}`), { id: primary.id, name: 'Primary', monthlyLimit: 2 });
  assert.throws(() => reopened.authenticate(`Bearer ${other.token}`), { status: 401, code: 'INVALID_GATEWAY_KEY' });
  assert.throws(() => reopened.authenticate(primary.token), { status: 401, code: 'INVALID_GATEWAY_KEY' });
  assert.throws(() => reopened.reserveCall({ keyId: other.id, provider: 'solana', operation: 'token.profile', runId: 'run-2' }), {
    status: 429, code: 'GATEWAY_KEY_REVOKED',
  });
  assert.deepEqual(reopened.usage(primary.id).byProvider, {
    coingecko: { used: 1, success: 0, failed: 1, pending: 0 },
    solana: { used: 1, success: 0, failed: 0, pending: 1 },
  });
  assert.equal(reopened.finishCall(pending, { status: 'success' }), true);
  assert.equal(reopened.usage(primary.id).byProvider.solana.success, 1);
});

test('gateway quotas use calendar months in UTC', (t) => {
  let now = new Date('2026-12-31T23:59:59.999Z');
  const store = new GatewayStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const key = store.createKey({ name: 'Month boundary', monthlyLimit: 1 });
  const call = { keyId: key.id, provider: 'solana', operation: 'token.profile', runId: 'month-test' };
  const december = store.reserveCall(call);
  assert.deepEqual(store.usage(key.id).window, {
    start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z',
  });
  now = new Date('2027-01-01T00:00:00.000Z');
  assert.equal(store.usage(key.id).used, 0);
  store.reserveCall(call);
  store.finishCall(december, { status: 'success' });
  assert.deepEqual(store.usage(key.id), {
    window: { start: '2027-01-01T00:00:00.000Z', end: '2027-02-01T00:00:00.000Z' },
    used: 1,
    limit: 1,
    byProvider: { solana: { used: 1, success: 0, failed: 0, pending: 1 } },
  });
});

test('independent SQLite writers cannot both reserve the final quota unit', { timeout: 12_000 }, async (t) => {
  const path = tempPath(t);
  const store = new GatewayStore(path);
  t.after(() => store.close());
  const key = store.createKey({ name: 'Concurrent use', monthlyLimit: 1 });
  const storeUrl = new URL('../src/gateway-store.mjs', import.meta.url).href;
  const workerCode = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.storeUrl).then(({ GatewayStore }) => {
      const store = new GatewayStore(workerData.path);
      parentPort.once('message', () => {
        try {
          store.reserveCall({ keyId: workerData.keyId, provider: 'solana', operation: 'token.profile', runId: 'concurrent' });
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
  const workers = [1, 2].map(() => new Worker(workerCode, { eval: true, workerData: { path, storeUrl, keyId: key.id } }));
  t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
  const ready = await Promise.all(workers.map((worker) => once(worker, 'message')));
  assert.deepEqual(ready.flat(), ['ready', 'ready']);
  const pending = Promise.all(workers.map((worker) => once(worker, 'message')));
  for (const worker of workers) worker.postMessage('reserve');
  const responses = (await pending).flat().sort();
  assert.deepEqual(responses, ['GATEWAY_QUOTA_EXCEEDED', 'reserved']);
  assert.equal(store.usage(key.id).used, 1);
});
