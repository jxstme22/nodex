import { randomUUID } from 'node:crypto';
import { canonicalJson, sha256Hex } from './canonical.mjs';
import { AppError } from './errors.mjs';

// The 2026-07-28 MCP Tasks extension uses a flat handle and inlines the
// original tool result in tasks/get. Persist control state and the finished
// report only. Requests, credentials and intermediate runs stay in memory.
const DAY = 86_400_000;
const DEADLINE = 10 * 60_000;
const MAX_STEPS = 10; // Two checks each for up to five wallets.
const MAX_REPORT_BYTES = 256 * 1024;
const MAX_TASKS = 4096;
const MAX_WORKSPACE_TASKS = 200;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new AppError('Invalid research task.', { code: 'INVALID_ARGUMENT', status: 400 });
const missing = () => new AppError('Task not found or expired.', { code: 'TASK_NOT_FOUND', status: 404 });
const ack = () => ({ resultType: 'complete' });
const failures = {
  internal: 'The research worker could not finish the task.',
  interrupted: 'Research stopped before completion. Check existing receipts before starting a new task.',
  timeout: 'The research deadline elapsed. Check existing receipts before starting a new task.',
};

// The HTTP handler reauthorizes each operation. Restrict even a key with
// workspace history access to its own handles and its own execution mode.
function scope(credential) {
  const { id, integrationKeyId = null, mode = 'live' } = credential ?? {};
  if (!id || typeof id !== 'string' || (integrationKeyId !== null &&
      (typeof integrationKeyId !== 'string' || !integrationKeyId)) || !['test', 'live'].includes(mode)) throw missing();
  return {
    workspace: sha256Hex(id),
    owner: sha256Hex(canonicalJson([id, integrationKeyId, mode])),
  };
}

function describe(row, creation = false) {
  const task = {
    resultType: creation ? 'task' : 'complete',
    taskId: row.id, status: row.status,
    createdAt: new Date(row.created_ms).toISOString(),
    lastUpdatedAt: new Date(row.updated_ms).toISOString(),
    ttlMs: row.expires_ms - row.created_ms,
    pollIntervalMs: 2000,
    statusMessage: row.done + ' of ' + row.total + ' checks finished.',
  };
  if (task.status === 'cancelled') task.statusMessage = 'Cancelled. ' + task.statusMessage;
  if (task.status === 'failed') {
    task.statusMessage = failures[row.failure] ?? failures.internal;
    if (!creation) task.error = { code: -32603, message: task.statusMessage };
  }
  if (task.status === 'completed') {
    const result = JSON.parse(row.result_json);
    if (result.isError) task.statusMessage = 'Research returned an error. ' + task.statusMessage;
    if (!creation) task.result = result;
  }
  return task;
}

function serializeReport(result) {
  if (result?.resultType !== 'complete' || !Array.isArray(result.content)) throw invalid();
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > MAX_REPORT_BYTES || /cnk_[a-z0-9_-]{43}/i.test(json)) throw invalid();
  return json;
}

// Exactly one runner per gateway. If it disappears, reports remain available
// and unfinished work fails at its deadline. Never restore a bearer or replay
// old provider calls automatically after a crash.
export function createMcpTasks({ store, ttlMs = DAY, maxConcurrent = 8, maxPerWorkspace = 2 }) {
  const { db } = store;
  const now = () => store.now().getTime();
  for (const limit of [ttlMs, maxConcurrent, maxPerWorkspace]) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw invalid();
  }
  ttlMs = Math.min(ttlMs, DAY, store.resultTtlSeconds ? store.resultTtlSeconds * 1000 : DAY);
  const active = new Map();
  let closed = false;
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_mcp_tasks (
      id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL, owner_hash TEXT NOT NULL, retry_hash TEXT NOT NULL, input_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('working','completed','cancelled','failed')),
      created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL,
      done INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
      result_json TEXT, failure TEXT,
      UNIQUE(owner_hash, retry_hash)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_mcp_tasks_expiry ON gateway_mcp_tasks(expires_ms);
    CREATE INDEX IF NOT EXISTS gateway_mcp_tasks_workspace ON gateway_mcp_tasks(workspace_hash, status);
  `);
  // If the operator reduces retention, apply it to reports already on disk.
  db.prepare('UPDATE gateway_mcp_tasks SET expires_ms = created_ms + ? WHERE expires_ms > created_ms + ?').run(ttlMs, ttlMs);

  function purge() {
    const at = now();
    db.prepare('DELETE FROM gateway_mcp_tasks WHERE expires_ms <= ?').run(at);
    db.prepare(`UPDATE gateway_mcp_tasks SET status='failed', failure='timeout', updated_ms=?
      WHERE status='working' AND created_ms <= ?`).run(at, at - DEADLINE);
    for (const job of active.values()) if (job.until <= at) job.expire();
  }
  purge();

  function lookup(credential, taskId) {
    if (closed) throw new AppError('Task service unavailable.', { code: 'TASKS_UNAVAILABLE', status: 503 });
    if (typeof taskId !== 'string' || taskId.length !== 36) throw missing();
    const row = db.prepare('SELECT * FROM gateway_mcp_tasks WHERE id=? AND owner_hash=?')
      .get(taskId, scope(credential).owner);
    if (!row) throw missing();
    const at = now();
    if (row.expires_ms <= at || (row.status === 'working' && row.created_ms + DEADLINE <= at)) {
      purge();
      if (row.expires_ms <= at) throw missing();
      return lookup(credential, taskId);
    }
    return row;
  }

  function settle(id, status, result = null, failure = null) {
    return db.prepare(`UPDATE gateway_mcp_tasks SET status=?, updated_ms=?, result_json=?, failure=?
      WHERE id=? AND status='working'`).run(status, now(), result, failure, id).changes;
  }

  async function work(job, { steps, runStep, finish }) {
    const { id, controller, until } = job;
    const { signal } = controller;
    function proceed() {
      if (closed || signal.aborted) return false;
      if (now() >= until) {
        purge();
        return false;
      }
      return db.prepare("SELECT 1 FROM gateway_mcp_tasks WHERE id=? AND status='working'").get(id);
    }
    const outputs = [];
    try {
      for (const [index, step] of steps.entries()) {
        if (!proceed()) return;
        // The per-run key is private to the worker. The task's public UUID
        // cannot be used to predict another run's workspace idempotency key.
        const output = await runStep(step, { index, taskId: id, idempotencyKey: randomUUID(), signal });
        if (!proceed()) return;
        outputs.push(output);
        db.prepare("UPDATE gateway_mcp_tasks SET done=?, updated_ms=? WHERE id=? AND status='working'")
          .run(outputs.length, now(), id);
      }
      if (!proceed()) return;
      const result = await finish(outputs);
      if (proceed()) settle(id, 'completed', serializeReport(result));
    } catch (error) {
      if (!proceed()) return;
      if (error instanceof AppError) {
        // Expected tool failures are completed CallToolResults. Never persist
        // messages, details or stacks originating from credentials or providers.
        const text = 'Unable to finish the investigation. Check access and usage limits before retrying.';
        settle(id, 'completed', serializeReport({ resultType: 'complete', content: [{ type: 'text', text }], isError: true }));
      } else settle(id, 'failed', null, 'internal');
    }
  }

  function create(credential, { idempotencyKey, input, steps, runStep, finish } = {}) {
    if (closed) throw new AppError('Task service unavailable.', { code: 'TASKS_UNAVAILABLE', status: 503 });
    const { owner, workspace } = scope(credential);
    if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey) ||
        !isObject(input) || !Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS ||
        typeof runStep !== 'function' || typeof finish !== 'function') throw invalid();
    // The transport may release or reuse its input objects before setImmediate.
    // Snapshot the validated plan so its size and targets cannot change in flight.
    const plan = structuredClone(steps);
    const retryHash = sha256Hex(idempotencyKey);
    const inputHash = sha256Hex(canonicalJson(input));
    const id = randomUUID();
    purge();
    const row = store.transaction(() => {
      const existing = db.prepare('SELECT * FROM gateway_mcp_tasks WHERE owner_hash=? AND retry_hash=?').get(owner, retryHash);
      if (existing) {
        if (existing.input_hash !== inputHash) throw new AppError('That key belongs to a different investigation.',
          { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
        return existing;
      }
      // Count both other processes and local in-flight steps that may still
      // settle after a cancellation. A retry never consumes another slot.
      const running = new Map([...active].map(([key, job]) => [key, job.workspace]));
      for (const entry of db.prepare("SELECT id, workspace_hash FROM gateway_mcp_tasks WHERE status='working'").all()) {
        running.set(entry.id, entry.workspace_hash);
      }
      if (running.size >= maxConcurrent || [...running.values()].filter(x => x === workspace).length >= maxPerWorkspace ||
          db.prepare('SELECT count(*) AS n FROM gateway_mcp_tasks WHERE workspace_hash=?').get(workspace).n >= MAX_WORKSPACE_TASKS ||
          db.prepare('SELECT count(*) AS n FROM gateway_mcp_tasks').get().n >= MAX_TASKS) {
        throw new AppError('Research task limit reached. Try again later.', { code: 'TASK_LIMIT_EXCEEDED', status: 429 });
      }
      const at = now();
      db.prepare(`INSERT INTO gateway_mcp_tasks
        (id, workspace_hash, owner_hash, retry_hash, input_hash, status, created_ms, updated_ms, expires_ms, total)
        VALUES (?, ?, ?, ?, ?, 'working', ?, ?, ?, ?)`)
        .run(id, workspace, owner, retryHash, inputHash, at, at, at + ttlMs, plan.length);
      return db.prepare('SELECT * FROM gateway_mcp_tasks WHERE id=?').get(id);
    });
    if (row.id === id) {
      const until = Math.min(row.expires_ms, row.created_ms + DEADLINE);
      const controller = new AbortController();
      const deadline = Promise.withResolvers();
      // A provider can ignore abort while finishing a receipt. Keep its
      // slot until it settles or the hard deadline, even after cancellation.
      // After expiry, a late return can never touch the database again.
      const job = { id, until, workspace, controller, expire() {
        active.delete(id);
        controller.abort();
        deadline.resolve();
      } };
      active.set(id, job);
      let timer;
      function onDeadline() {
        const remaining = until - now();
        if (remaining > 0) {
          timer = setTimeout(onDeadline, remaining).unref();
          return;
        }
        try { purge(); } catch { job.expire(); }
      }
      timer = setTimeout(onDeadline, Math.max(1, until - now())).unref();
      // Commit first, then start the task on a later turn. A disconnected
      // HTTP request has no effect on the scheduled work.
      const executing = new Promise(resolve => setImmediate(resolve))
        .then(() => work(job, { steps: plan, runStep, finish }))
        .catch(() => {
          // If SQLite itself is unavailable, allow the deadline sweep to
          // recover this task rather than generating an unhandled rejection.
          if (controller.signal.aborted) return;
          try { settle(id, 'failed', null, 'internal'); } catch {}
        });
      job.promise = Promise.race([executing, deadline.promise]).finally(() => {
        clearTimeout(timer);
        active.delete(id);
      });
    }
    return describe(row, true);
  }

  async function close() {
    closed = true;
    for (const job of active.values()) {
      settle(job.id, 'failed', null, 'interrupted');
      job.controller.abort();
    }
    await Promise.all([...active.values()].map(job => job.promise));
  }

  return {
    create, purge, close,
    get: (credential, id) => describe(lookup(credential, id)),
    update(credential, id) {
      lookup(credential, id);
      // This task never elicits input. Ignore unmatched response IDs.
      return ack();
    },
    cancel(credential, id) {
      const row = lookup(credential, id);
      if (row.status === 'working' && settle(id, 'cancelled')) active.get(id)?.controller.abort();
      return ack();
    },
  };
}
