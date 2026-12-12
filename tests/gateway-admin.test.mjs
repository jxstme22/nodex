import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAttestor, verifyAttestation } from '../src/attestations.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';

const adminPath = fileURLToPath(new URL('../src/gateway-admin.mjs', import.meta.url));

function runAdmin(args, database) {
  return spawnSync(process.execPath, [adminPath, ...args], {
    encoding: 'utf8', env: { ...process.env, CRYPTONODE_GATEWAY_DB: database, CRYPTONODE_ATTESTATION_KEY_FILE: '', CRYPTONODE_RATE_CARD: '' },
  });
}

test('gateway admin issues, reports usage for, and revokes a persisted key', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cryptonode-admin-'));
  const database = join(directory, 'gateway.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const issue = runAdmin(['issue', 'SDK customer', '--monthly-limit', '25'], database);
  assert.equal(issue.status, 0);
  const { id, name, monthlyLimit, token } = JSON.parse(issue.stdout);
  assert.equal(name, 'SDK customer');
  assert.equal(monthlyLimit, 25);
  assert.ok(/^cnk_[A-Za-z0-9_-]{43}$/.test(token));

  const store = new GatewayStore(database);
  try {
    assert.equal(store.authenticate(`Bearer ${token}`).id, id);
    const attempt = store.reserveCall({ keyId: id, provider: 'solana-rpc', operation: 'solana.token_mint', runId: 'admin-test' });
    store.finishCall(attempt, { status: 'success' });
  } finally {
    store.close();
  }

  const usage = runAdmin(['usage', id], database);
  assert.equal(usage.status, 0);
  const report = JSON.parse(usage.stdout);
  assert.equal(report.id, id);
  assert.equal(report.used, 1);
  assert.equal(report.limit, 25);
  assert.equal(report.byProvider['solana-rpc'].success, 1);
  assert.ok(!usage.stdout.includes(token));

  const revoke = runAdmin(['revoke', id], database);
  assert.equal(revoke.status, 0);
  assert.deepEqual(JSON.parse(revoke.stdout), { id, revoked: true });
  assert.deepEqual(JSON.parse(runAdmin(['revoke', id], database).stdout), { id, revoked: false });

  const reopened = new GatewayStore(database);
  try {
    assert.throws(() => reopened.authenticate(`Bearer ${token}`), { code: 'INVALID_GATEWAY_KEY' });
  } finally {
    reopened.close();
  }
});

test('gateway admin validates a database path and keeps help independent of configuration', () => {
  const help = runAdmin(['--help'], '');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /issue <name> --monthly-limit/);
  const invalid = runAdmin(['issue', 'Customer', '--monthly-limit', '1'], '');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /CRYPTONODE_GATEWAY_DB/);
});

test('recovery releases the held balance and signs the result with the existing gateway key', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'nodex-admin-recover-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, 'gateway.sqlite');
  const attestor = createAttestor({ keyPath: join(directory, 'attestation-ed25519.pem') });
  const store = new GatewayStore(database, { now: () => new Date(Date.now() - 6 * 60_000) });
  t.after(() => store.close());
  const key = store.createKey({ name: 'Recovery fixture', monthlyLimit: 5 });
  store.creditBalance(key.id, { amountMicros: 4_000, reference: 'local-test-credit' });
  const quote = store.createQuote({
    id: randomUUID(), keyId: key.id, toolId: 'pb.solana.price_sanity', inputHash: 'a'.repeat(64),
    maxCostMicros: 1_500, priceMicros: 1_500, maxProviderCalls: 5, pricingVersion: 'recover-test',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const { run } = store.beginPaidRun({ keyId: key.id, quoteId: quote.id, inputHash: quote.inputHash, idempotencyKey: 'recovery-test' });
  assert.equal(store.getBalance(key.id).reservedMicros, 1_500);

  const recovered = runAdmin(['recover', key.id, run.id], database);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), { id: run.id, status: 'abandoned', chargedMicros: 0 });
  assert.deepEqual(store.getBalance(key.id), { currency: 'USD', availableMicros: 4_000, reservedMicros: 0 });
  const result = store.getPaidRun(key.id, run.id).result;
  const read = () => store.db.prepare('SELECT attestation_json AS json FROM gateway_run_attestations WHERE run_id = ?').get(run.id).json;
  const original = read();
  assert.deepEqual(verifyAttestation(JSON.parse(original), attestor.publicKeys().keys, result), { valid: true, resultMatches: true });
  assert.equal(runAdmin(['recover', key.id, run.id], database).status, 0);
  assert.equal(read(), original);
});
