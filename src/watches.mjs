import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { AppError } from './errors.mjs';
import { requireScope, runScope } from './key-scopes.mjs';
import { diffRun } from './run-history.mjs';
import { hasTransactionSignatures } from './solana-programs.mjs';
import { addMissingColumns, recordAudit } from './workspace-controls.mjs';

// Playbook Watch: re-run a Playbook on a schedule, billed to the workspace like any run, and
// optionally POST a signed webhook when the answer changes.
export const WATCH_LIMITS = Object.freeze({ perKey: 10, minIntervalMinutes: 15, maxIntervalMinutes: 10_080, maxFailures: 5 });
export const WATCH_NOTIFY = ['change', 'material_change', 'every'];
const DELIVERY_BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000];
const MAX_DELIVERY_ATTEMPTS = DELIVERY_BACKOFF_MS.length + 1;
const DELIVERY_TIMEOUT_MS = 10_000;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const GUARD_ID = 'pb.solana.guard';
const TRANSACTION_PREFLIGHT_ID = 'pb.solana.tx_preflight';
export const WEBHOOK_RETENTION_DAYS = 30;
const PAUSE_CODES = new Set([
  'INSUFFICIENT_BALANCE', 'DAILY_BUDGET_EXCEEDED', 'PER_CALL_BUDGET_EXCEEDED', 'PRICE_LIMIT_EXCEEDED', 'TOOL_NOT_PRICED',
  'INTEGRATION_KEY_REQUIRED', 'INVALID_GATEWAY_KEY', 'INVALID_ARGUMENT', 'MANAGED_PROVIDER_DISABLED', 'UNKNOWN_TOOL',
  'COINGECKO_KEY_REQUIRED', 'TOOL_NOT_OFFERED', 'WATCH_KEY_INACTIVE', 'WATCH_AUTHORIZATION_REQUIRED', 'INSUFFICIENT_SCOPE', 'SECRET_KEY_REQUIRED',
]);

function signedWatchArguments(toolId, args) {
  return (toolId === TRANSACTION_PREFLIGHT_ID || toolId === GUARD_ID)
    && typeof args?.transaction === 'string'
    && hasTransactionSignatures(Buffer.from(args.transaction, 'base64'));
}

export function initializeWatches(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_watches (
      id TEXT PRIMARY KEY NOT NULL,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      tool_id TEXT NOT NULL,
      arguments_json TEXT NOT NULL,
      interval_minutes INTEGER NOT NULL CHECK (interval_minutes BETWEEN ${WATCH_LIMITS.minIntervalMinutes} AND ${WATCH_LIMITS.maxIntervalMinutes}),
      notify TEXT NOT NULL CHECK (notify IN ('change', 'material_change', 'every')),
      webhook_url TEXT,
      webhook_secret TEXT,
      max_cost_micros INTEGER NOT NULL CHECK (max_cost_micros >= 0),
      status TEXT NOT NULL CHECK (status IN ('active', 'paused')),
      pause_reason TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      runs INTEGER NOT NULL DEFAULT 0,
      next_run_at TEXT NOT NULL,
      last_run_id TEXT,
      last_run_at TEXT,
      last_outcome TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK ((webhook_url IS NULL) = (webhook_secret IS NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_watches_due ON gateway_watches(status, next_run_at);
    CREATE INDEX IF NOT EXISTS gateway_watches_key ON gateway_watches(key_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS gateway_watch_deliveries (
      id TEXT PRIMARY KEY NOT NULL,
      watch_id TEXT NOT NULL REFERENCES gateway_watches(id) ON DELETE CASCADE,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      run_id TEXT,
      event TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_status INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_watch_deliveries_due ON gateway_watch_deliveries(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS gateway_watch_deliveries_watch ON gateway_watch_deliveries(watch_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS gateway_watch_deliveries_created ON gateway_watch_deliveries(created_at);
  `);
  addMissingColumns(db, 'gateway_watches', {
    run_once: 'INTEGER NOT NULL DEFAULT 0 CHECK (run_once IN (0, 1))',
    owner_integration_id: 'TEXT',
    workspace_authorized: 'INTEGER NOT NULL DEFAULT 0 CHECK (workspace_authorized IN (0, 1))',
  });
  const signed = db.prepare(`
    SELECT id, tool_id AS toolId, arguments_json AS argumentsJson FROM gateway_watches
    WHERE tool_id IN (?, ?) AND json_type(arguments_json, '$.transaction') = 'text'
  `).all(TRANSACTION_PREFLIGHT_ID, GUARD_ID);
  for (const watch of signed) {
    if (!signedWatchArguments(watch.toolId, JSON.parse(watch.argumentsJson))) continue;
    db.prepare(`
      UPDATE gateway_watches SET arguments_json = json_remove(arguments_json, '$.transaction'),
        status = 'paused', pause_reason = 'SIGNED_TRANSACTION_REMOVED' WHERE id = ? AND arguments_json = ?
    `).run(watch.id, watch.argumentsJson);
  }
  // Registered legacy watches did not record who delegated the authority. Keep their settings and history for a signed-in owner to resume.
  db.exec(`
    UPDATE gateway_watches SET status = 'paused', pause_reason = 'WATCH_AUTHORIZATION_REQUIRED'
    WHERE status = 'active' AND owner_integration_id IS NULL AND workspace_authorized = 0
      AND EXISTS (SELECT 1 FROM gateway_accounts WHERE key_id = gateway_watches.key_id)
  `);
}

function invalid(message, code = 'INVALID_ARGUMENT') {
  return new AppError(message, { code, status: 400 });
}

// Addresses a webhook may never reach: private, loopback, link-local, shared, documentation, multicast, and reserved ranges.
const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) BLOCKED.addSubnet(network, prefix, 'ipv6');

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !BLOCKED.check(address, 'ipv4');
  if (family !== 6) return false;
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicAddress(mapped[1]);
  if (/^::ffff:/i.test(address)) return false;
  return !BLOCKED.check(address, 'ipv6');
}

export function validateWebhookUrl(value) {
  if (typeof value !== 'string' || value.length > 2_048) throw invalid('webhookUrl must be an HTTPS URL.', 'INVALID_WEBHOOK_URL');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid('webhookUrl must be an HTTPS URL.', 'INVALID_WEBHOOK_URL');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !['', '443', '8443'].includes(url.port)) {
    throw invalid('webhookUrl must be https:// on port 443 or 8443, without credentials or a fragment.', 'INVALID_WEBHOOK_URL');
  }
  if (isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home|lan|corp|intranet)$/.test(host)) {
    throw invalid('webhookUrl must use a public DNS name, not an IP address or an internal name.', 'INVALID_WEBHOOK_URL');
  }
  return url.href;
}

export function signWebhook(secret, timestamp, body) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

// Sends one webhook over HTTPS to an address resolved and checked here, so DNS cannot be re-pointed in between.
export async function sendWebhook(target, { body, headers }, { resolve = lookup, timeoutMs = DELIVERY_TIMEOUT_MS } = {}) {
  const url = new URL(validateWebhookUrl(target));
  const deadline = performance.now() + timeoutMs;
  let timer;
  let addresses;
  try {
    addresses = await Promise.race([
      resolve(url.hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(deliveryTimeout()), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const list = Array.isArray(addresses) ? addresses : [addresses];
  if (!list.length || list.some(({ address }) => !isPublicAddress(address))) {
    throw new AppError('The webhook host resolves to a non-public address.', { code: 'WEBHOOK_ADDRESS_BLOCKED', status: 400 });
  }
  const [{ address, family }] = list;
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) throw deliveryTimeout();
  return postPinned(url, { address, family }, { body, headers }, { timeoutMs: remainingMs });
}

function deliveryTimeout() {
  return new AppError('The webhook endpoint timed out.', { code: 'WEBHOOK_TIMEOUT', status: 504 });
}

// POSTs to url while connecting only to the given address. TLS still verifies the certificate for url's host name.
export function postPinned(url, { address, family }, { body, headers }, { timeoutMs = DELIVERY_TIMEOUT_MS, ca } = {}) {
  return new Promise((resolvePromise, reject) => {
    const request = httpsRequest({
      host: url.hostname, servername: url.hostname, port: url.port || 443, path: `${url.pathname}${url.search}`, method: 'POST',
      headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      lookup: (_host, options, callback) => (options?.all ? callback(null, [{ address, family }]) : callback(null, address, family)),
      agent: false, ...(ca && { ca }),
    }, (response) => {
      response.resume();
      response.on('error', () => {});
      resolvePromise({ status: response.statusCode });
      response.destroy();
    });
    const timer = setTimeout(() => request.destroy(deliveryTimeout()), timeoutMs);
    request.once('close', () => clearTimeout(timer));
    request.on('error', reject);
    request.end(body);
  });
}

const WATCH_COLUMNS = `id, run_once AS runOnce, key_id AS keyId, tool_id AS toolId, arguments_json AS argumentsJson, interval_minutes AS intervalMinutes,
  notify, webhook_url AS webhookUrl, max_cost_micros AS maxCostMicros, status, pause_reason AS pauseReason,
  owner_integration_id AS ownerIntegrationId, workspace_authorized AS workspaceAuthorized,
  consecutive_failures AS consecutiveFailures, runs, next_run_at AS nextRunAt, last_run_id AS lastRunId, last_run_at AS lastRunAt,
  last_outcome AS lastOutcome, created_at AS createdAt, updated_at AS updatedAt`;

function present(row) {
  if (!row) return null;
  const { argumentsJson, keyId, webhookUrl, ownerIntegrationId, workspaceAuthorized, runOnce, ...watch } = row;
  return { ...watch, ...(runOnce && { once: true }), arguments: JSON.parse(argumentsJson), webhook: webhookUrl ? { url: webhookUrl } : null };
}

// Keep order within a workspace while allowing other workspaces in the batch to make progress.
export async function dispatchWorkspaceBatch(rows, dispatch) {
  const workspaces = new Map();
  for (const row of rows) {
    const queue = workspaces.get(row.keyId) ?? [];
    if (!queue.length) workspaces.set(row.keyId, queue);
    queue.push(row);
  }
  return Promise.allSettled([...workspaces.values()].map(async (queue) => {
    const results = [];
    for (const row of queue) results.push(await dispatch(row));
    return results;
  }));
}

// emit(keyId, type, data) forwards watch results to workspace webhooks. skip(keyId) lets the server hold
// a paused workspace's watches without running or failing them.
export function createWatches({ store, billing, getToolDefinition, prepareTool, now = () => store.now(), deliver = sendWebhook, emit = () => {}, skip = () => false, onError = () => {} }) {
  const read = (keyId, id) => store.db.prepare(`SELECT ${WATCH_COLUMNS} FROM gateway_watches WHERE key_id = ? AND id = ?`).get(keyId, id);
  const requireWatch = (keyId, id) => {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw invalid('watchId must be a TracePier ID.');
    const row = read(keyId, id);
    if (!row) throw new AppError('Watch not found.', { code: 'WATCH_NOT_FOUND', status: 404 });
    return row;
  };

  function requireWatchScopes(credential, toolId, webhookUrl) {
    requireScope(credential, runScope(getToolDefinition(toolId), GUARD_ID));
    requireScope(credential, 'runs:read');
    requireScope(credential, 'policy:read');
    if (webhookUrl) requireScope(credential, 'webhooks:write');
  }

  function verifyWorkspaceDelegation(keyId, workspaceAuthorized) {
    const ledger = store.db.prepare('SELECT 1 FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(keyId);
    if (!ledger) throw new AppError('The watch workspace is inactive.', { code: 'WATCH_KEY_INACTIVE', status: 409 });
    if (!store.isRegisteredAccount(keyId)) return;
    if (!workspaceAuthorized) {
      throw new AppError('Resume this watch with an authorized live API key or dashboard session.', { code: 'WATCH_AUTHORIZATION_REQUIRED', status: 409 });
    }
    const liveKey = store.db.prepare(`
      SELECT 1 FROM gateway_integration_keys WHERE key_id = ? AND mode = 'live' AND revoked_at IS NULL
        AND paused_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1
    `).get(keyId, now().toISOString());
    if (!liveKey) throw new AppError('The workspace needs an active live API key to run this watch.', { code: 'INTEGRATION_KEY_REQUIRED', status: 409 });
  }

  function scheduledCredential(watch) {
    if (watch.ownerIntegrationId) {
      const credential = store.getScheduledCredential(watch.keyId, watch.ownerIntegrationId);
      if (!credential) throw new AppError('The watch API key is inactive.', { code: 'WATCH_KEY_INACTIVE', status: 409 });
      requireWatchScopes(credential, watch.toolId, watch.webhookUrl);
      return credential;
    }
    verifyWorkspaceDelegation(watch.keyId, watch.workspaceAuthorized);
    return undefined;
  }

  function creatorFor(keyId, credential, toolId, webhookUrl) {
    if (credential?.mode === 'test') throw invalid('Creating or resuming a watch requires a live credential.');
    requireWatchScopes(credential, toolId, webhookUrl);
    const ownerIntegrationId = credential?.integrationKeyId ?? null;
    const workspaceAuthorized = Number(Boolean(credential?.accountId && !ownerIntegrationId));
    scheduledCredential({ keyId, toolId, webhookUrl, ownerIntegrationId, workspaceAuthorized });
    return { ownerIntegrationId, workspaceAuthorized };
  }

  function deliveryState(keyId, watchId, event) {
    if (skip(keyId)) return 'hold';
    const watch = read(keyId, watchId);
    if (!watch || watch.pauseReason === 'SIGNED_TRANSACTION_REMOVED') return 'cancel';
    try {
      scheduledCredential(watch);
    } catch (error) {
      if (error instanceof AppError) return 'cancel';
      throw error;
    }
    if (watch.status === 'active' || (event === 'watch.paused' && watch.pauseReason !== 'PAUSED_BY_USER')) return 'allow';
    return 'hold';
  }

  function cancelPriorDeliveries(keyId, watchId) {
    store.db.prepare(`
      UPDATE gateway_watch_deliveries SET status = 'failed', last_error = 'WATCH_AUTHORIZATION_CHANGED'
      WHERE watch_id = ? AND status = 'pending'
    `).run(watchId);
    store.db.prepare(`
      UPDATE gateway_webhook_deliveries SET status = 'failed', last_error = 'WATCH_AUTHORIZATION_CHANGED'
      WHERE key_id = ? AND event_type = 'watch.result' AND status = 'pending' AND event_id IN (
        SELECT id FROM gateway_webhook_events WHERE key_id = ? AND type = 'watch.result'
          AND json_extract(payload_json, '$.data.watchId') = ?
      )
    `).run(keyId, keyId, watchId);
  }

  function enqueue(watch, { event, runId = null, payload }) {
    if (!watch.webhookUrl) return;
    let json = JSON.stringify(payload);
    if (Buffer.byteLength(json) > MAX_PAYLOAD_BYTES) json = JSON.stringify({ ...payload, run: { ...payload.run, signals: undefined, truncated: true }, diff: undefined });
    const at = now().toISOString();
    store.db.prepare(`
      INSERT INTO gateway_watch_deliveries (id, watch_id, key_id, run_id, event, payload_json, status, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(randomUUID(), watch.id, watch.keyId, runId, event, json, at, at);
  }

  function pause(watch, reason, { notify = true } = {}) {
    const at = now().toISOString();
    store.db.prepare("UPDATE gateway_watches SET status = 'paused', pause_reason = ?, updated_at = ? WHERE id = ?").run(reason, at, watch.id);
    if (notify) enqueue(watch, { event: 'watch.paused', payload: { event: 'watch.paused', watchId: watch.id, toolId: watch.toolId, reason, occurredAt: at } });
  }

  async function runWatch(watch, scheduledAt) {
    let outcome;
    try {
      const credential = scheduledCredential(watch);
      outcome = await billing.runAsKey(watch.keyId, {
        toolId: watch.toolId, arguments: JSON.parse(watch.argumentsJson), maxCostMicros: watch.maxCostMicros,
        idempotencyKey: `watch:${watch.id}:${Date.parse(scheduledAt)}`,
      }, credential);
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'WATCH_RUN_ERROR';
      if (!(error instanceof AppError)) onError(error);
      const failures = watch.consecutiveFailures + 1;
      store.db.prepare('UPDATE gateway_watches SET consecutive_failures = ?, last_outcome = ?, updated_at = ? WHERE id = ?').run(failures, code, now().toISOString(), watch.id);
      if (PAUSE_CODES.has(code)) pause(watch, code, { notify: !['WATCH_KEY_INACTIVE', 'WATCH_AUTHORIZATION_REQUIRED', 'SECRET_KEY_REQUIRED', 'INSUFFICIENT_SCOPE'].includes(code) });
      else if (failures >= WATCH_LIMITS.maxFailures) pause(watch, 'REPEATED_FAILURES');
      return { watchId: watch.id, error: code };
    }
    const { run } = outcome;
    const failed = run.status === 'failed';
    const failures = failed ? watch.consecutiveFailures + 1 : 0;
    store.db.prepare(`
      UPDATE gateway_watches SET runs = runs + 1, last_run_id = ?, last_run_at = ?, last_outcome = ?, consecutive_failures = ?, updated_at = ? WHERE id = ?
    `).run(run.id, run.finishedAt ?? now().toISOString(), run.status, failures, now().toISOString(), watch.id);
    if (failed) {
      if (failures >= WATCH_LIMITS.maxFailures) pause(watch, 'REPEATED_FAILURES');
      return { watchId: watch.id, runId: run.id, status: run.status };
    }
    let diff = null;
    try {
      diff = diffRun(store, watch.keyId, run.id);
    } catch (error) {
      if (error?.code !== 'HISTORY_NOT_FOUND') onError(error);
    }
    const notify = (watch.notify === 'every' || (watch.notify === 'change' && diff?.changed) || (watch.notify === 'material_change' && diff?.materialChange))
      && deliveryState(watch.keyId, watch.id, 'watch.result') === 'allow';
    if (notify) {
      const data = run.result?.data ?? {};
      const payload = {
        event: 'watch.result', watchId: watch.id, toolId: watch.toolId, runId: run.id, occurredAt: now().toISOString(),
        changed: diff?.changed ?? false, materialChange: diff?.materialChange ?? false, previousRunId: diff?.previousRunId ?? null,
        run: {
          status: run.status, riskLevel: data.riskLevel ?? null, subject: data.subject ?? null, chargedMicros: run.billing.chargedMicros,
          signals: (data.signals ?? []).map(({ id, severity, title }) => ({ id, severity, title })),
          policy: run.result?.policy ?? null,
        },
        diff: diff && { riskLevel: diff.riskLevel, status: diff.status, signals: diff.signals, checks: diff.checks },
        attestation: run.attestation ?? null,
      };
      enqueue(watch, { event: 'watch.result', runId: run.id, payload });
      emit(watch.keyId, 'watch.result', payload);
    }
    return { watchId: watch.id, runId: run.id, status: run.status, notified: Boolean(notify && watch.webhookUrl) };
  }

  async function deliverOne(row) {
    const permission = deliveryState(row.keyId, row.watchId, row.event);
    if (permission !== 'allow') {
      if (permission === 'cancel') {
        store.db.prepare("UPDATE gateway_watch_deliveries SET status = 'failed', last_error = 'WATCH_AUTHORIZATION_REQUIRED' WHERE id = ? AND status = 'pending' AND next_attempt_at = ?").run(row.id, row.lease);
      }
      return;
    }
    const watch = store.db.prepare('SELECT webhook_url AS url, webhook_secret AS secret FROM gateway_watches WHERE id = ?').get(row.watchId);
    const at = now();
    if (!watch?.url) {
      store.db.prepare("UPDATE gateway_watch_deliveries SET status = 'failed', last_error = 'WEBHOOK_REMOVED' WHERE id = ? AND status = 'pending' AND next_attempt_at = ?").run(row.id, row.lease);
      return;
    }
    const timestamp = Math.floor(at.getTime() / 1000);
    const headers = {
      'content-type': 'application/json', 'user-agent': 'TracePier-Webhooks/1', 'x-nodex-event': row.event,
      'x-tracepier-event': row.event, 'x-tracepier-delivery': row.id, 'x-tracepier-signature': signWebhook(watch.secret, timestamp, row.payloadJson),
      'x-nodex-delivery': row.id, 'x-nodex-signature': signWebhook(watch.secret, timestamp, row.payloadJson),
    };
    let status = null;
    let error = null;
    try {
      ({ status } = await deliver(watch.url, { body: row.payloadJson, headers }));
    } catch (failure) {
      error = failure instanceof AppError ? failure.code : 'WEBHOOK_NETWORK_ERROR';
    }
    const attempts = row.attempts + 1;
    if (status >= 200 && status < 300) {
      store.db.prepare("UPDATE gateway_watch_deliveries SET status = 'delivered', attempts = ?, last_status = ?, last_error = NULL, delivered_at = ? WHERE id = ? AND status = 'pending' AND next_attempt_at = ?").run(attempts, status, at.toISOString(), row.id, row.lease);
      return;
    }
    const final = attempts >= MAX_DELIVERY_ATTEMPTS || error === 'WEBHOOK_ADDRESS_BLOCKED';
    store.db.prepare("UPDATE gateway_watch_deliveries SET status = ?, attempts = ?, last_status = ?, last_error = ?, next_attempt_at = ? WHERE id = ? AND status = 'pending' AND next_attempt_at = ?").run(
      final ? 'failed' : 'pending', attempts, status, error ?? `HTTP_${status}`,
      new Date(at.getTime() + DELIVERY_BACKOFF_MS[Math.min(attempts - 1, DELIVERY_BACKOFF_MS.length - 1)]).toISOString(), row.id, row.lease,
    );
  }

  return {
    deliveryState,

    create(keyId, input = {}, { credential, actor } = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Send the watch as a JSON object.');
      const unknown = Object.keys(input).find((key) => !['toolId', 'arguments', 'intervalMinutes', 'notify', 'webhookUrl', 'maxCostMicros', 'once'].includes(key));
      if (unknown) throw invalid(`Unsupported field: ${unknown}.`);
      const definition = typeof input.toolId === 'string' ? getToolDefinition(input.toolId) : null;
      if (!definition || definition.kind !== 'playbook') throw invalid('toolId must be a Playbook.');
      const args = input.arguments ?? {};
      prepareTool(definition.id, args);
      if (signedWatchArguments(definition.id, args)) throw invalid('Watches require an unsigned transaction. Use Transaction Preflight for a one-time simulation.');
      const price = billing.pricing(definition.id);
      if (!price) throw new AppError('This Playbook has no managed price.', { code: 'TOOL_NOT_PRICED', status: 404 });
      const once = input.once === undefined ? false : input.once;
      if (typeof once !== 'boolean' || (once && input.webhookUrl != null)) throw invalid('Use a boolean once flag. One-time checks use workspace history only.');
      const intervalMinutes = input.intervalMinutes ?? 60;
      if (!Number.isInteger(intervalMinutes) || intervalMinutes < WATCH_LIMITS.minIntervalMinutes || intervalMinutes > WATCH_LIMITS.maxIntervalMinutes) {
        throw invalid(`intervalMinutes must be a whole number from ${WATCH_LIMITS.minIntervalMinutes} to ${WATCH_LIMITS.maxIntervalMinutes}.`);
      }
      const notify = input.notify ?? 'change';
      if (!WATCH_NOTIFY.includes(notify)) throw invalid(`notify must be one of ${WATCH_NOTIFY.join(', ')}.`);
      const maxCostMicros = input.maxCostMicros ?? price.maxCostMicros;
      if (!Number.isSafeInteger(maxCostMicros) || maxCostMicros < price.maxCostMicros) {
        throw new AppError('maxCostMicros is below the Playbook price.', { code: 'PRICE_LIMIT_EXCEEDED', status: 409, details: { maxCostMicros: price.maxCostMicros } });
      }
      const webhookUrl = input.webhookUrl === undefined || input.webhookUrl === null ? null : validateWebhookUrl(input.webhookUrl);
      const webhookSecret = webhookUrl ? `whsec_${randomBytes(32).toString('base64url')}` : null;
      const id = randomUUID();
      const at = now().toISOString();
      store.transaction(() => {
        const { ownerIntegrationId, workspaceAuthorized } = creatorFor(keyId, credential, definition.id, webhookUrl);
        if (once && store.db.prepare(`SELECT 1 FROM gateway_watches
          WHERE key_id = ? AND tool_id = ? AND arguments_json = ? AND run_once = 1 AND status = 'active'`)
          .get(keyId, definition.id, JSON.stringify(args))) throw invalid('A recheck is already pending for these inputs.');
        const { count } = store.db.prepare('SELECT count(*) AS count FROM gateway_watches WHERE key_id = ?').get(keyId);
        if (count >= WATCH_LIMITS.perKey) throw new AppError(`A workspace can keep ${WATCH_LIMITS.perKey} watches. Delete one first.`, { code: 'WATCH_LIMIT', status: 409 });
        store.db.prepare(`
          INSERT INTO gateway_watches (id, key_id, tool_id, arguments_json, interval_minutes, notify, webhook_url, webhook_secret, max_cost_micros, status, next_run_at, created_at, updated_at, owner_integration_id, workspace_authorized, run_once)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
        `).run(id, keyId, definition.id, JSON.stringify(args), intervalMinutes, notify, webhookUrl, webhookSecret, maxCostMicros,
          once ? new Date(Date.parse(at) + intervalMinutes * 60_000).toISOString() : at, at, at, ownerIntegrationId, workspaceAuthorized, Number(once));
        if (actor) recordAudit(store, keyId, { actor, action: 'watch.created', target: id, details: { toolId: definition.id } });
      });
      return { watch: present(read(keyId, id)), ...(webhookSecret && { webhookSecret }) };
    },

    list(keyId) {
      return store.db.prepare(`SELECT ${WATCH_COLUMNS} FROM gateway_watches WHERE key_id = ? ORDER BY created_at DESC`).all(keyId).map(present);
    },

    get(keyId, id) {
      const watch = present(requireWatch(keyId, id));
      const deliveries = store.db.prepare(`
        SELECT id, run_id AS runId, event, status, attempts, last_status AS lastStatus, last_error AS lastError,
          next_attempt_at AS nextAttemptAt, created_at AS createdAt, delivered_at AS deliveredAt
        FROM gateway_watch_deliveries WHERE watch_id = ? ORDER BY created_at DESC LIMIT 10
      `).all(id).map((row) => ({ ...row }));
      return { ...watch, deliveries };
    },

    setStatus(keyId, id, status, { credential, actor } = {}) {
      return store.transaction(() => {
        const watch = requireWatch(keyId, id);
        const at = now().toISOString();
        if (status === 'active') {
          if (watch.runOnce) throw invalid('Create a new one-time check to schedule it again.');
          const args = JSON.parse(watch.argumentsJson);
          prepareTool(watch.toolId, args);
          if (signedWatchArguments(watch.toolId, args)) throw invalid('Watches require an unsigned transaction.');
          const owner = creatorFor(keyId, credential, watch.toolId, watch.webhookUrl);
          if (owner.ownerIntegrationId !== watch.ownerIntegrationId || owner.workspaceAuthorized !== watch.workspaceAuthorized) {
            cancelPriorDeliveries(keyId, id);
          }
          store.db.prepare(`
            UPDATE gateway_watches SET status = 'active', pause_reason = NULL, consecutive_failures = 0, next_run_at = ?,
              updated_at = ?, owner_integration_id = ?, workspace_authorized = ? WHERE id = ?
          `).run(at, at, owner.ownerIntegrationId, owner.workspaceAuthorized, id);
        } else {
          store.db.prepare("UPDATE gateway_watches SET status = 'paused', pause_reason = 'PAUSED_BY_USER', updated_at = ? WHERE id = ?").run(at, id);
        }
        if (actor) recordAudit(store, keyId, { actor, action: status === 'active' ? 'watch.resumed' : 'watch.paused', target: id });
        return present(read(keyId, id));
      });
    },

    remove(keyId, id, { actor } = {}) {
      return store.transaction(() => {
        requireWatch(keyId, id);
        store.db.prepare('DELETE FROM gateway_watches WHERE key_id = ? AND id = ?').run(keyId, id);
        if (actor) recordAudit(store, keyId, { actor, action: 'watch.deleted', target: id });
        return { deleted: true };
      });
    },

    // Runs due watches. Each claim moves next_run_at forward first, so overlapping ticks never run a watch twice.
    async runDue({ limit = 5 } = {}) {
      const at = now();
      const due = store.db.prepare(`
        SELECT ${WATCH_COLUMNS} FROM gateway_watches WHERE status = 'active' AND next_run_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM gateway_workspace_controls AS workspace
            WHERE workspace.key_id = gateway_watches.key_id AND workspace.paused_at IS NOT NULL
          )
        ORDER BY row_number() OVER (PARTITION BY key_id ORDER BY next_run_at, id), next_run_at, id LIMIT ?
      `).all(at.toISOString(), limit);
      const batches = await dispatchWorkspaceBatch(due, async (watch) => {
        if (skip(watch.keyId)) return { watchId: watch.id, skipped: 'WORKSPACE_PAUSED' };
        const next = new Date(at.getTime() + watch.intervalMinutes * 60_000).toISOString();
        // Consume a one-shot atomically before work, including on timeout or process restart.
        const claimed = watch.runOnce
          ? store.db.prepare(`UPDATE gateway_watches SET status = 'paused', pause_reason = 'ONCE_CLAIMED', updated_at = ?
              WHERE id = ? AND next_run_at = ? AND status = 'active'`).run(at.toISOString(), watch.id, watch.nextRunAt)
          : store.db.prepare("UPDATE gateway_watches SET next_run_at = ? WHERE id = ? AND next_run_at = ? AND status = 'active'").run(next, watch.id, watch.nextRunAt);
        return claimed.changes === 1 ? runWatch(watch, watch.nextRunAt) : null;
      });
      return batches.flatMap((batch) => {
        if (batch.status === 'fulfilled') return batch.value.filter(Boolean);
        onError(batch.reason);
        return [];
      });
    },

    async deliverDue({ limit = 10 } = {}) {
      const rows = store.db.prepare(`
        SELECT id, key_id AS keyId, watch_id AS watchId, event, payload_json AS payloadJson, attempts, next_attempt_at AS nextAttemptAt
        FROM gateway_watch_deliveries WHERE status = 'pending' AND next_attempt_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM gateway_workspace_controls AS workspace
            WHERE workspace.key_id = gateway_watch_deliveries.key_id AND workspace.paused_at IS NOT NULL
          )
        ORDER BY row_number() OVER (PARTITION BY key_id ORDER BY next_attempt_at, id), next_attempt_at, id LIMIT ?
      `).all(now().toISOString(), limit);
      const batches = await dispatchWorkspaceBatch(rows, async (row) => {
        const lease = new Date(now().getTime() + DELIVERY_TIMEOUT_MS * 3).toISOString();
        const claim = store.db.prepare("UPDATE gateway_watch_deliveries SET next_attempt_at = ? WHERE id = ? AND status = 'pending' AND attempts = ? AND next_attempt_at = ?")
          .run(lease, row.id, row.attempts, row.nextAttemptAt);
        if (claim.changes === 1) await deliverOne({ ...row, lease });
      });
      for (const batch of batches) if (batch.status === 'rejected') onError(batch.reason);
      return rows.length;
    },
  };
}
