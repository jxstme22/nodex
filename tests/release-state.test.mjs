import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertProviderPlan, assertQuiescent, backupReleaseState, validateReleaseTree } from '../scripts/release-state.mjs';

const time = '2026-12-11T12:00:00.000Z';
const future = '2026-12-11T12:05:00.000Z';

function gatewayFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'nodex-release-state-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gateway = join(directory, 'effective.sqlite');
  const db = new DatabaseSync(gateway);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE gateway_keys (id TEXT PRIMARY KEY);
    CREATE TABLE gateway_balances (balance INTEGER);
    CREATE TABLE gateway_quotes (id TEXT PRIMARY KEY, price_micros INTEGER, expires_at TEXT);
    CREATE TABLE gateway_paid_runs (quote_id TEXT, status TEXT);
    CREATE TABLE gateway_approvals (status TEXT, expires_at TEXT);
  `);
  t.after(() => db.close());
  return { directory, gateway, db };
}

test('release archives exclude symlinks and private files from the committed tree', () => {
  const entry = (path, mode = '100644') => `${mode} blob ${'a'.repeat(40)}\t${path}\0`;
  assert.doesNotThrow(() => validateReleaseTree(entry('src/server.mjs') + entry('tests/fixtures/wallet.json')));
  assert.throws(() => validateReleaseTree(entry('src/private-link', '120000')), /regular Git blobs/);
  for (const path of ['src/fixtures/.env.local', 'src/live.sqlite-wal', 'config/provider-keys.secret', 'config/attestation.pem']) {
    assert.throws(() => validateReleaseTree(entry(path)), /private or generated file/);
  }
});

test('release refuses running work and old paid quotes or approvals in the beta', (t) => {
  const { gateway, db } = gatewayFixture(t);
  db.prepare('INSERT INTO gateway_quotes VALUES (?, ?, ?)').run('free', 0, future);
  assert.doesNotThrow(() => assertQuiescent(gateway, 'playbooks', time));
  db.prepare('INSERT INTO gateway_paid_runs VALUES (?, ?)').run('free', 'running');
  assert.throws(() => assertQuiescent(gateway, 'playbooks', time), /active reservation/);
  db.exec("UPDATE gateway_paid_runs SET status = 'complete';");
  db.prepare('INSERT INTO gateway_quotes VALUES (?, ?, ?)').run('paid', 50, future);
  assert.throws(() => assertQuiescent(gateway, 'playbooks', time), /Paid quotes are still open/);
  assert.doesNotThrow(() => assertQuiescent(gateway, 'compatibility', time));
  db.prepare('INSERT INTO gateway_paid_runs VALUES (?, ?)').run('paid', 'complete');
  db.prepare('INSERT INTO gateway_approvals VALUES (?, ?)').run('pending', future);
  assert.throws(() => assertQuiescent(gateway, 'playbooks', time), /Approval reviews are still pending/);
  assert.doesNotThrow(() => assertQuiescent(gateway, 'playbooks', future));
});

test('both release profiles wait for active MCP tasks between Playbook runs', (t) => {
  const { gateway, db } = gatewayFixture(t);
  const profiles = ['playbooks', 'compatibility'];
  for (const profile of profiles) assert.doesNotThrow(() => assertQuiescent(gateway, profile, time));
  db.exec('CREATE TABLE gateway_mcp_tasks (status TEXT NOT NULL, expires_ms INTEGER NOT NULL);');
  const add = db.prepare('INSERT INTO gateway_mcp_tasks VALUES (?, ?)');
  for (const status of ['completed', 'cancelled', 'failed']) add.run(status, Date.parse(future));
  add.run('working', Date.parse(time));
  for (const profile of profiles) assert.doesNotThrow(() => assertQuiescent(gateway, profile, time));
  add.run('working', Date.parse(future));
  for (const profile of profiles) {
    assert.throws(() => assertQuiescent(gateway, profile, time), /MCP tasks are still working/);
    assert.doesNotThrow(() => assertQuiescent(gateway, profile, future));
  }
});

test('release captures the effective databases including WAL writes, plus custom key files', (t) => {
  const { directory, gateway, db } = gatewayFixture(t);
  db.exec('INSERT INTO gateway_balances VALUES (1000000)');
  const pool = join(directory, 'effective-pool.sqlite');
  const poolDb = new DatabaseSync(pool);
  poolDb.exec('CREATE TABLE pool_watch_policies (id TEXT); INSERT INTO pool_watch_policies VALUES (\'fixture\');');
  poolDb.close();
  const attestation = join(directory, 'custom-signing-file');
  const provider = join(directory, 'custom-wrapping-file');
  writeFileSync(attestation, 'fixture attestation file', { mode: 0o600 });
  writeFileSync(provider, 'fixture provider file', { mode: 0o600 });
  const release = '20261211T120000';
  backupReleaseState({ gateway, pool, attestation, provider, configuredProvider: true }, directory, release);
  const primary = join(directory, `gateway-${release}.sqlite`);
  const backup = new DatabaseSync(primary, { readOnly: true });
  const poolBackup = new DatabaseSync(join(directory, `pool-watch-${release}.sqlite`), { readOnly: true });
  try {
    assert.equal(backup.prepare('SELECT balance FROM gateway_balances').get().balance, 1_000_000);
    assert.equal(poolBackup.prepare('SELECT id FROM pool_watch_policies').get().id, 'fixture');
    assert.equal(statSync(primary).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(directory, `attestation-ed25519-${release}.pem`), 'utf8'), readFileSync(attestation, 'utf8'));
    assert.equal(readFileSync(join(directory, `provider-keys-${release}.secret`), 'utf8'), readFileSync(provider, 'utf8'));
    assert.throws(() => assertQuiescent(join(directory, 'missing.sqlite'), 'playbooks', time), /database file is missing/);
  } finally {
    backup.close();
    poolBackup.close();
  }
});

test('the approved free rate card preflight rejects a paid candidate without contacting a service', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nodex-rate-card-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/release-smoke.mjs', import.meta.url));
  const approved = fileURLToPath(new URL('../config/rate-card-v1.json', import.meta.url));
  const candidate = JSON.parse(readFileSync(approved, 'utf8'));
  candidate.tools['pb.solana.market_outlook'] = 30_000;
  const paid = join(dir, 'paid.json');
  writeFileSync(paid, JSON.stringify(candidate));
  const validate = (path) => spawnSync(process.execPath, [script, 'validate', '-', 'playbooks', path], { encoding: 'utf8' });
  assert.equal(validate(approved).status, 0);
  const attempt = validate(paid);
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /Every beta Playbook price must be zero/);
});

test('release probes require explicit approval for a hosted paid operator plan', () => {
  const service = { hostedManagedCoinGecko: true, allowPaidManagedCoinGecko: false };
  const catalog = { active: {}, old: { supersededBy: 'active' } };
  assert.doesNotThrow(() => assertProviderPlan(service, { tools: { active: 0, old: 12_000 } }, { catalog }));
  assert.throws(() => assertProviderPlan(service, { tools: { active: 12_000 } }, { catalog }), /CG_ALLOW_PAID_MANAGED_RUNS=true/);
  assert.doesNotThrow(() => assertProviderPlan({ ...service, allowPaidManagedCoinGecko: true }, { tools: { active: 12_000 } }, { catalog }));
});
