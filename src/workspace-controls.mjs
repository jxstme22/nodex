import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

// Workspace-wide controls: the kill switch that pauses every API key at once, and an audit trail of
// who changed keys, policy, approvals, and webhooks.

// Adds columns that an older database lacks. SQLite has no ADD COLUMN IF NOT EXISTS.
export function addMissingColumns(db, table, columns) {
  const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
  for (const [name, definition] of Object.entries(columns)) {
    if (!present.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

export function initializeWorkspaceControls(db) {
  addMissingColumns(db, 'gateway_integration_keys', {
    kind: "TEXT NOT NULL DEFAULT 'secret' CHECK (kind IN ('secret', 'agent'))",
    mode: "TEXT NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'test'))",
    scopes_json: 'TEXT',
    paused_at: 'TEXT',
    pause_reason: 'TEXT',
    daily_action_limit_micros: 'INTEGER CHECK (daily_action_limit_micros >= 0)',
    approval_above_micros: 'INTEGER CHECK (approval_above_micros >= 0)',
    oauth_client_id: 'TEXT',
  });
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_workspace_controls (
      key_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_keys(id),
      paused_at TEXT,
      pause_reason TEXT,
      paused_by TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS gateway_audit_events (
      id TEXT PRIMARY KEY NOT NULL,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      at TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      details_json TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_audit_events_key_at ON gateway_audit_events(key_id, at DESC);
  `);
}

const MAX_AUDIT_EVENTS = 500;

// actor is a short description: "dashboard", "key:<label>", or "operator".
export function recordAudit(store, keyId, { actor, action, target = null, details = null }) {
  const at = store.now().toISOString();
  store.db.prepare(`
    INSERT INTO gateway_audit_events (id, key_id, at, actor, action, target, details_json) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), keyId, at, String(actor).slice(0, 160), action, target, details === null ? null : JSON.stringify(details));
  store.db.prepare(`
    DELETE FROM gateway_audit_events WHERE id IN (
      SELECT id FROM gateway_audit_events WHERE key_id = ? ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET ?
    )
  `).run(keyId, MAX_AUDIT_EVENTS);
}

export function listAudit(store, keyId, { limit = 50 } = {}) {
  const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
  return store.db.prepare(`
    SELECT id, at, actor, action, target, details_json AS detailsJson FROM gateway_audit_events
    WHERE key_id = ? ORDER BY at DESC, rowid DESC LIMIT ?
  `).all(keyId, bounded).map(({ detailsJson, ...event }) => ({ ...event, details: detailsJson ? JSON.parse(detailsJson) : null }));
}

export function workspacePause(store, keyId) {
  const row = store.db.prepare(`
    SELECT paused_at AS pausedAt, pause_reason AS reason, paused_by AS pausedBy FROM gateway_workspace_controls WHERE key_id = ?
  `).get(keyId);
  return row?.pausedAt ? { paused: true, pausedAt: row.pausedAt, reason: row.reason, pausedBy: row.pausedBy } : { paused: false };
}

function readReason(reason) {
  if (reason === undefined || reason === null || reason === '') return null;
  if (typeof reason !== 'string' || reason.length > 300) {
    throw new AppError('reason must be text of at most 300 characters.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return reason.trim() || null;
}

// The kill switch. While paused, every API key of the workspace answers 403 WORKSPACE_PAUSED, scheduled
// watches skip their runs, and only the dashboard can resume. Pausing twice changes nothing.
export function pauseWorkspace(store, keyId, { reason, actor }) {
  const text = readReason(reason);
  return store.transaction(() => {
    const current = workspacePause(store, keyId);
    if (current.paused) return { ...current, changed: false };
    const at = store.now().toISOString();
    store.db.prepare(`
      INSERT INTO gateway_workspace_controls (key_id, paused_at, pause_reason, paused_by) VALUES (?, ?, ?, ?)
      ON CONFLICT (key_id) DO UPDATE SET paused_at = excluded.paused_at, pause_reason = excluded.pause_reason, paused_by = excluded.paused_by
    `).run(keyId, at, text, actor);
    recordAudit(store, keyId, { actor, action: 'workspace.paused', details: { reason: text } });
    return { ...workspacePause(store, keyId), changed: true };
  });
}

export function resumeWorkspace(store, keyId, { actor }) {
  return store.transaction(() => {
    if (!workspacePause(store, keyId).paused) return { paused: false, changed: false };
    store.db.prepare('UPDATE gateway_workspace_controls SET paused_at = NULL, pause_reason = NULL, paused_by = NULL WHERE key_id = ?').run(keyId);
    recordAudit(store, keyId, { actor, action: 'workspace.resumed' });
    return { paused: false, changed: true };
  });
}

export function assertWorkspaceActive(store, keyId) {
  const pause = workspacePause(store, keyId);
  if (pause.paused) {
    throw new AppError('This workspace is paused. Resume it from the dashboard to use its API keys.', {
      code: 'WORKSPACE_PAUSED', status: 403, details: { pausedAt: pause.pausedAt, reason: pause.reason },
    });
  }
}
