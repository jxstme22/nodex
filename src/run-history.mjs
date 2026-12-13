import { canonicalJson, sha256Hex } from './canonical.mjs';
import { AppError } from './errors.mjs';
import { SANDBOX_PRICING_VERSION } from './gateway-store.mjs';
import { RECHECK_ID, observations } from './playbooks/recheck.mjs';

// Playbook result history: a compact digest of every settled Playbook run, kept after the full
// result expires, so the same question can be compared over time ("what changed").
export const HISTORY_RETENTION_DAYS = 180;
const MAX_VALUE_CHARS = 200;

export function initializeHistory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_playbook_snapshots (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_paid_runs(id),
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      tool_id TEXT NOT NULL,
      subject_hash TEXT NOT NULL,
      subject_json TEXT NOT NULL,
      status TEXT NOT NULL,
      risk_level TEXT,
      digest_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_playbook_snapshots_subject
      ON gateway_playbook_snapshots(key_id, tool_id, subject_hash, created_at DESC);
    CREATE INDEX IF NOT EXISTS gateway_playbook_snapshots_recent
      ON gateway_playbook_snapshots(key_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS gateway_quotes_by_question
      ON gateway_quotes(key_id, tool_id, input_hash);
  `);
}

function compactValue(value) {
  if (value === null || ['number', 'boolean'].includes(typeof value)) return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length <= MAX_VALUE_CHARS ? value : `${text.slice(0, MAX_VALUE_CHARS)}…`;
}

// The subject without format, so compact and full runs of the same question share a history.
export function subjectOf(data) {
  const { format, ...subject } = data?.subject ?? {};
  return subject;
}

export function digestPlaybook(data) {
  return {
    status: data.status,
    riskLevel: data.riskLevel ?? null,
    signals: (data.signals ?? []).map(({ id, severity, value }) => ({ id, severity, value: compactValue(value ?? null) })),
    checks: (data.checks ?? []).map(({ field, subject, agree }) => ({ field, ...(subject && { subject }), agree })),
  };
}

export function recordSnapshot(store, { keyId, runId, toolId, result, createdAt }) {
  const data = result?.data;
  if (!data?.playbook || !['complete', 'partial'].includes(result.status)) return null;
  const subject = subjectOf(data);
  const subjectJson = canonicalJson(subject);
  const digest = digestPlaybook(data);
  if (toolId === RECHECK_ID) {
    digest.observations = data.summary.current;
    digest.version = data.summary.targetVersion;
  } else {
    digest.observations = observations(data);
    digest.version = data.playbook.version;
  }
  store.db.prepare(`
    INSERT INTO gateway_playbook_snapshots (run_id, key_id, tool_id, subject_hash, subject_json, status, risk_level, digest_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id) DO NOTHING
  `).run(runId, keyId, toolId, sha256Hex(`${toolId}\n${subjectJson}`), subjectJson, data.status, digest.riskLevel, JSON.stringify(digest), createdAt);
  return digest;
}

// Only the authenticated workspace, execution mode and exact question can supply
// a baseline. Older snapshots without measured values start a new baseline.
export function latestObservation(store, keyId, sandbox, { playbookId, arguments: args }) {
  const hash = input => sha256Hex(canonicalJson(input));
  const repeat = { playbookId, arguments: args };
  const latest = store.db.prepare(`
    SELECT s.run_id AS runId, s.created_at AS createdAt, s.digest_json AS digest
    FROM gateway_quotes q
    JOIN gateway_paid_runs r ON r.quote_id=q.id AND r.key_id=q.key_id
    JOIN gateway_playbook_snapshots s ON s.run_id=r.id AND s.key_id=r.key_id AND s.tool_id=q.tool_id
    WHERE q.key_id=? AND (q.pricing_version=?)=?
      AND ((q.tool_id=? AND q.input_hash IN (?,?)) OR (q.tool_id=? AND q.input_hash IN (?,?)))
    ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1
  `).get(keyId, SANDBOX_PRICING_VERSION, Number(sandbox), playbookId, hash(args), hash({...args,format:'compact'}),
    RECHECK_ID, hash(repeat), hash({...repeat,format:'compact'}));
  if (!latest) return null;
  const {version,observations: rows} = JSON.parse(latest.digest);
  return Array.isArray(rows) ? {version,observations:rows,runId:latest.runId,createdAt:latest.createdAt} : null;
}

function snapshotRow(row) {
  if (!row) return null;
  return {
    runId: row.runId, toolId: row.toolId, subjectHash: row.subjectHash, subject: JSON.parse(row.subjectJson),
    status: row.status, riskLevel: row.riskLevel, createdAt: row.createdAt, digest: JSON.parse(row.digestJson),
  };
}

const COLUMNS = `snapshot.run_id AS runId, snapshot.tool_id AS toolId, snapshot.subject_hash AS subjectHash, snapshot.subject_json AS subjectJson,
  snapshot.status, snapshot.risk_level AS riskLevel, snapshot.digest_json AS digestJson, snapshot.created_at AS createdAt`;

export function listSnapshots(store, keyId, { toolId, subjectHash, limit = 20 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AppError('limit must be 1–100.', { code: 'INVALID_ARGUMENT', status: 400 });
  if (subjectHash !== undefined && !/^[a-f0-9]{64}$/.test(subjectHash)) throw new AppError('subjectHash must be a SHA-256 hex digest.', { code: 'INVALID_ARGUMENT', status: 400 });
  const filters = ['key_id = ?'];
  const values = [keyId];
  if (toolId) {
    filters.push('tool_id = ?');
    values.push(toolId);
  }
  if (subjectHash) {
    filters.push('subject_hash = ?');
    values.push(subjectHash);
  }
  return store.db.prepare(`SELECT ${COLUMNS} FROM gateway_playbook_snapshots AS snapshot WHERE ${filters.join(' AND ')} ORDER BY created_at DESC, snapshot.rowid DESC LIMIT ?`)
    .all(...values, limit).map(snapshotRow).map(({ digest, ...row }) => ({ ...row, signalCounts: countSeverities(digest.signals) }));
}

function countSeverities(signals) {
  const counts = {};
  for (const { severity } of signals) counts[severity] = (counts[severity] ?? 0) + 1;
  return counts;
}

export function getSnapshot(store, keyId, runId) {
  return snapshotRow(store.db.prepare(`SELECT ${COLUMNS} FROM gateway_playbook_snapshots AS snapshot WHERE key_id = ? AND run_id = ?`).get(keyId, runId));
}

export function previousSnapshot(store, keyId, snapshot) {
  // The quote already records whether a run used fixtures, including for snapshots written before this filter.
  return snapshotRow(store.db.prepare(`
    SELECT ${COLUMNS} FROM gateway_playbook_snapshots AS snapshot
    JOIN gateway_paid_runs AS prior_run ON prior_run.id = snapshot.run_id
    JOIN gateway_quotes AS prior_quote ON prior_quote.id = prior_run.quote_id
    JOIN gateway_paid_runs AS reference_run ON reference_run.id = ? AND reference_run.key_id = snapshot.key_id
    JOIN gateway_quotes AS reference_quote ON reference_quote.id = reference_run.quote_id
    WHERE snapshot.key_id = ? AND snapshot.tool_id = ? AND snapshot.subject_hash = ?
      AND (snapshot.created_at < ? OR (snapshot.created_at = ? AND snapshot.rowid < (SELECT rowid FROM gateway_playbook_snapshots WHERE run_id = ?)))
      AND (prior_quote.pricing_version = ?) = (reference_quote.pricing_version = ?)
    ORDER BY snapshot.created_at DESC, snapshot.rowid DESC LIMIT 1
  `).get(snapshot.runId, keyId, snapshot.toolId, snapshot.subjectHash, snapshot.createdAt, snapshot.createdAt, snapshot.runId,
    SANDBOX_PRICING_VERSION, SANDBOX_PRICING_VERSION));
}

export function diffDigests(previous, current) {
  const before = new Map((previous?.signals ?? []).map((item) => [item.id, item]));
  const after = new Map(current.signals.map((item) => [item.id, item]));
  const added = [...after.values()].filter(({ id }) => !before.has(id)).map(({ id, severity, value }) => ({ id, severity, value }));
  const removed = [...before.values()].filter(({ id }) => !after.has(id)).map(({ id, severity, value }) => ({ id, severity, value }));
  const changed = [...after.values()].filter(({ id }) => before.has(id)).flatMap((item) => {
    const old = before.get(item.id);
    const severityChanged = old.severity !== item.severity;
    const valueChanged = canonicalJson(old.value) !== canonicalJson(item.value);
    return severityChanged || valueChanged ? [{ id: item.id, from: { severity: old.severity, value: old.value }, to: { severity: item.severity, value: item.value }, severityChanged }] : [];
  });
  const checkKey = ({ field, subject }) => `${field}\n${subject ?? ''}`;
  const oldChecks = new Map((previous?.checks ?? []).map((item) => [checkKey(item), item]));
  const checks = current.checks.filter((item) => oldChecks.has(checkKey(item)) && oldChecks.get(checkKey(item)).agree !== item.agree)
    .map((item) => ({ field: item.field, ...(item.subject && { subject: item.subject }), from: oldChecks.get(checkKey(item)).agree, to: item.agree }));
  const riskChanged = (previous?.riskLevel ?? null) !== current.riskLevel;
  return {
    changed: Boolean(previous) && (riskChanged || previous.status !== current.status || added.length > 0 || removed.length > 0 || changed.some(({ severityChanged }) => severityChanged) || checks.length > 0),
    materialChange: Boolean(previous) && (riskChanged || added.some(({ severity }) => ['critical', 'warning'].includes(severity)) || changed.some(({ severityChanged }) => severityChanged)),
    riskLevel: { from: previous?.riskLevel ?? null, to: current.riskLevel },
    status: { from: previous?.status ?? null, to: current.status },
    signals: { added, removed, changed },
    checks,
  };
}

export function diffRun(store, keyId, runId) {
  const snapshot = getSnapshot(store, keyId, runId);
  if (!snapshot) throw new AppError('No Playbook history for this run. Only settled Playbook runs are recorded.', { code: 'HISTORY_NOT_FOUND', status: 404 });
  const previous = previousSnapshot(store, keyId, snapshot);
  return {
    runId, toolId: snapshot.toolId, subject: snapshot.subject, subjectHash: snapshot.subjectHash, createdAt: snapshot.createdAt,
    previousRunId: previous?.runId ?? null, previousAt: previous?.createdAt ?? null,
    ...diffDigests(previous?.digest ?? null, snapshot.digest),
  };
}

export function purgeHistory(store) {
  const cutoff = new Date(store.now().getTime() - HISTORY_RETENTION_DAYS * 86_400_000).toISOString();
  return store.db.prepare('DELETE FROM gateway_playbook_snapshots WHERE created_at < ?').run(cutoff).changes;
}
