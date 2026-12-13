import assert from 'node:assert/strict';
import { chmodSync, constants, copyFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const privateName = /(?:^|\/)(?:\.env(?:\.|$)|\.(?:tracepier|cryptonode)(?:\/|$)|node_modules\/|\.DS_Store$)|(?:\.(?:sqlite|db)(?:[-.]|$)|\.pem$|\.key$|\.log$|secret|keypair)/i;

export function validateReleaseTree(tree) {
  for (const record of tree.split('\0').filter(Boolean)) {
    const entry = /^(100644|100755) blob [0-9a-f]+\t([^\n\r\t]+)$/.exec(record);
    assert.ok(entry, 'Release files must be regular Git blobs with ordinary names');
    assert.ok(!privateName.test(entry[2]), 'A private or generated file is present in the release tree');
  }
}

function effectivePaths(pid) {
  assert.match(pid, /^[1-9]\d*$/, 'The gateway service must have a live process');
  const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  const readSetting = name => env.find(item => item.startsWith(`${name}=`))?.slice(name.length + 1);
  const setting = name => readSetting(name.replace(/^CRYPTONODE_/, 'TRACEPIER_')) ?? readSetting(name) ?? '';
  const gateway = setting('CRYPTONODE_GATEWAY_DB');
  const pool = setting('CRYPTONODE_POOL_WATCH_DB');
  assert.ok(isAbsolute(gateway) && (!pool || isAbsolute(pool)), 'Use absolute, persistent SQLite paths for releases');
  const attestation = setting('CRYPTONODE_ATTESTATION_KEY_FILE').trim() || join(dirname(gateway), 'attestation-ed25519.pem');
  const configuredProvider = setting('CRYPTONODE_PROVIDER_KEY_SECRET_FILE').trim();
  const provider = configuredProvider || join(dirname(gateway), 'provider-keys.secret');
  assert.ok(isAbsolute(attestation) && isAbsolute(provider), 'Use absolute signing and provider key paths');
  const hostedManagedCoinGecko = Boolean(setting('CRYPTONODE_PUBLIC_ORIGIN') && setting('CG_API_KEY') && setting('CG_MANAGED_ACCESS') === 'true');
  return { gateway, pool, attestation, provider, configuredProvider: Boolean(configuredProvider),
    hostedManagedCoinGecko, allowPaidManagedCoinGecko: setting('CG_ALLOW_PAID_MANAGED_RUNS') === 'true' };
}

export function assertProviderPlan(state, rateCard, before) {
  const hasBillableOffer = Object.entries(rateCard.tools).some(([id, price]) => !before.catalog[id]?.supersededBy && price > 0);
  assert.ok(!state.hostedManagedCoinGecko || !hasBillableOffer || state.allowPaidManagedCoinGecko,
    'Confirm paid CoinGecko use under an eligible plan and load CG_ALLOW_PAID_MANAGED_RUNS=true in the service environment before promotion.');
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

function openDatabase(path, tables) {
  assert.ok(statSync(path, { throwIfNoEntry: false })?.isFile(), 'An effective SQLite database file is missing');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000;');
    assert.ok(tables.every((table) => hasTable(db, table)), 'An effective SQLite database has an unexpected schema');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const gatewayTables = ['gateway_keys', 'gateway_balances', 'gateway_quotes', 'gateway_paid_runs'];

export function assertQuiescent(gateway, profile, now = new Date().toISOString()) {
  const db = openDatabase(gateway, gatewayTables);
  try {
    const running = db.prepare("SELECT COUNT(*) AS count FROM gateway_paid_runs WHERE status = 'running'").get().count;
    assert.equal(running, 0, 'A run still has an active reservation. Let it settle or recover it before release.');
    // An MCP task can be between Playbook runs, with no active reservation.
    if (hasTable(db, 'gateway_mcp_tasks')) {
      const { count: tasks } = db.prepare("SELECT COUNT(*) AS count FROM gateway_mcp_tasks WHERE status = 'working' AND expires_ms > ?").get(Date.parse(now));
      assert.equal(tasks, 0, 'MCP tasks are still working. Let them finish or expire before release.');
    }
    if (profile === 'playbooks') {
      const { count: quotes } = db.prepare(`
        SELECT COUNT(*) AS count FROM gateway_quotes AS q
        WHERE q.price_micros > 0 AND q.expires_at > ?
          AND NOT EXISTS (SELECT 1 FROM gateway_paid_runs AS r WHERE r.quote_id = q.id)
      `).get(now);
      assert.equal(quotes, 0, 'Paid quotes are still open. Let them settle or expire before releasing the beta.');
      if (hasTable(db, 'gateway_approvals')) {
        const { count: approvals } = db.prepare("SELECT COUNT(*) AS count FROM gateway_approvals WHERE status = 'pending' AND expires_at > ?").get(now);
        assert.equal(approvals, 0, 'Approval reviews are still pending. Let them resolve or expire before releasing the beta.');
      }
    }
  } finally {
    db.close();
  }
}

function backupDatabase(source, target, tables) {
  const db = openDatabase(source, tables);
  try {
    // SQLite creates a transactionally consistent copy including committed WAL pages.
    db.prepare('VACUUM INTO ?').run(target);
  } finally {
    db.close();
  }
  chmodSync(target, 0o600);
  const copy = openDatabase(target, tables);
  try {
    assert.ok(copy.prepare('PRAGMA integrity_check').all().every((row) => row.integrity_check === 'ok'), 'SQLite backup integrity check failed');
  } finally {
    copy.close();
  }
}

function backupKey(source, target) {
  const info = statSync(source, { throwIfNoEntry: false });
  assert.ok(info?.isFile() && (info.mode & 0o777) === 0o600, 'The effective signing and provider files must be regular files with mode 600');
  copyFileSync(source, target, constants.COPYFILE_EXCL);
}

export function backupReleaseState(state, backupDir, release) {
  assert.match(release, /^\d{8}T\d{6}$/);
  backupDatabase(state.gateway, join(backupDir, `gateway-${release}.sqlite`), gatewayTables);
  if (state.pool) backupDatabase(state.pool, join(backupDir, `pool-watch-${release}.sqlite`), ['pool_watch_policies']);
  backupKey(state.attestation, join(backupDir, `attestation-ed25519-${release}.pem`));
  if (state.configuredProvider || statSync(state.provider, { throwIfNoEntry: false })) {
    backupKey(state.provider, join(backupDir, `provider-keys-${release}.secret`));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const [action, file, ...args] = process.argv.slice(2);
  try {
    if (action === 'files') validateReleaseTree(readFileSync(0, 'utf8'));
    else if (action === 'capture') writeFileSync(file, JSON.stringify(effectivePaths(args[0])), { flag: 'wx' });
    else {
      const state = JSON.parse(readFileSync(file, 'utf8'));
      if (action === 'quiescent') assertQuiescent(state.gateway, args[0]);
      else if (action === 'backup') backupReleaseState(state, ...args);
      else if (action === 'provider-plan') assertProviderPlan(state, ...args.map((path) => JSON.parse(readFileSync(path, 'utf8'))));
      else throw new Error('Unknown release state check');
    }
  } catch (error) {
    // Assert messages are controlled. SQLite and OS errors can carry private file paths.
    console.error(error.code === 'ERR_ASSERTION' ? error.message : 'Release state check failed. Check service paths and permissions on the VM.');
    process.exitCode = 1;
  }
}
