import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';
import { dispatchWorkspaceBatch, sendWebhook, validateWebhookUrl, WEBHOOK_RETENTION_DAYS } from './watches.mjs';

// Workspace webhooks: endpoints subscribe to event types and receive signed POSTs.
// Every delivery of one event carries the same TracePier-Event-Id, so a receiver can drop duplicates.
export const WEBHOOK_EVENTS = Object.freeze({
  'test.ping': 'A test event sent from the dashboard or the API.',
  'run.settled': 'A paid or test run finished, with its status and charge.',
  'guard.denied': 'Agent Guard denied an action.',
  'approval.requested': 'Agent Guard sent an action to review and opened an approval request.',
  'approval.decided': 'Someone approved or denied an approval request.',
  'approval.expired': 'An approval request expired without a decision.',
  'balance.low': 'The available balance fell below $0.50.',
  'topup.credited': 'A USDC top-up was credited.',
  'watch.result': 'A Playbook watch ran and its answer changed (per the watch notify setting).',
  'workspace.paused': 'The kill switch paused every API key.',
  'workspace.resumed': 'The workspace was resumed.',
});
export const WEBHOOK_LIMITS = Object.freeze({ endpointsPerWorkspace: 5, disableAfterFailures: 100, rotationOverlapHours: 24 });
export const LOW_BALANCE_MICROS = 500_000;
const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
const MAX_EVENT_BYTES = 256 * 1024;
const ID = /^[a-f0-9-]{36}$/;

export function initializeWebhooks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_webhook_endpoints (
      id TEXT PRIMARY KEY NOT NULL,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      url TEXT NOT NULL,
      description TEXT,
      events_json TEXT NOT NULL,
      secret TEXT NOT NULL,
      previous_secret TEXT,
      previous_secret_expires_at TEXT,
      status TEXT NOT NULL CHECK (status IN ('enabled', 'disabled')),
      disabled_reason TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_success_at TEXT,
      last_failure_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_webhook_endpoints_key ON gateway_webhook_endpoints(key_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS gateway_webhook_events (
      id TEXT PRIMARY KEY NOT NULL,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_webhook_events_key ON gateway_webhook_events(key_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS gateway_webhook_events_created ON gateway_webhook_events(created_at);

    CREATE TABLE IF NOT EXISTS gateway_webhook_deliveries (
      id TEXT PRIMARY KEY NOT NULL,
      endpoint_id TEXT NOT NULL REFERENCES gateway_webhook_endpoints(id) ON DELETE CASCADE,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      event_id TEXT NOT NULL REFERENCES gateway_webhook_events(id),
      event_type TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 1,
      next_attempt_at TEXT NOT NULL,
      last_status INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_webhook_deliveries_due ON gateway_webhook_deliveries(status, next_attempt_at);
    CREATE INDEX IF NOT EXISTS gateway_webhook_deliveries_endpoint ON gateway_webhook_deliveries(endpoint_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS gateway_webhook_deliveries_event ON gateway_webhook_deliveries(event_id);
    CREATE INDEX IF NOT EXISTS gateway_webhook_deliveries_created ON gateway_webhook_deliveries(created_at);
  `);
}

function invalid(message, code = 'INVALID_ARGUMENT') {
  return new AppError(message, { code, status: 400 });
}

// One signature per active secret, so a receiver keeps verifying while it rolls a rotated secret out.
export function signatureHeader(secrets, timestamp, body) {
  return [`t=${timestamp}`, ...secrets.map((secret) => `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`)].join(',');
}

function readEvents(events) {
  if (events === undefined) return ['*'];
  if (!Array.isArray(events) || !events.length || events.length > 20 || events.some((event) => typeof event !== 'string')) {
    throw invalid('events must list event types, or ["*"] for every event.');
  }
  if (events.includes('*')) return ['*'];
  const unknown = events.find((event) => !Object.hasOwn(WEBHOOK_EVENTS, event));
  if (unknown) throw invalid(`Unknown event type: ${unknown}.`);
  return [...new Set(events)].sort();
}

function readDescription(description) {
  if (description === undefined || description === null || description === '') return null;
  if (typeof description !== 'string' || description.length > 200) throw invalid('description must be text of at most 200 characters.');
  return description.trim() || null;
}

const ENDPOINT_COLUMNS = `id, url, description, events_json AS eventsJson, status, disabled_reason AS disabledReason,
  consecutive_failures AS consecutiveFailures, last_success_at AS lastSuccessAt, last_failure_at AS lastFailureAt,
  previous_secret_expires_at AS previousSecretExpiresAt, created_at AS createdAt, updated_at AS updatedAt`;

function presentEndpoint(row) {
  if (!row) return null;
  const { eventsJson, previousSecretExpiresAt, ...endpoint } = row;
  return {
    ...endpoint,
    events: JSON.parse(eventsJson),
    failing: endpoint.status === 'enabled' && endpoint.consecutiveFailures > 0,
    ...(previousSecretExpiresAt && { rotation: { previousSecretExpiresAt } }),
  };
}

export function purgeWebhookHistory(store) {
  const cutoff = new Date(store.now().getTime() - WEBHOOK_RETENTION_DAYS * 86_400_000).toISOString();
  store.transaction(() => {
    store.db.prepare('DELETE FROM gateway_watch_deliveries WHERE created_at < ?').run(cutoff);
    store.db.prepare('DELETE FROM gateway_webhook_deliveries WHERE created_at < ?').run(cutoff);
    store.db.prepare(`
      DELETE FROM gateway_webhook_events WHERE created_at < ?
      AND NOT EXISTS (SELECT 1 FROM gateway_webhook_deliveries WHERE event_id = gateway_webhook_events.id)
    `).run(cutoff);
  });
}

export function createWebhooks({ store, now = () => store.now(), deliver = sendWebhook, onError = () => {}, watchDeliveryState = () => 'allow' }) {
  const readRow = (keyId, id) => store.db.prepare(`SELECT ${ENDPOINT_COLUMNS} FROM gateway_webhook_endpoints WHERE key_id = ? AND id = ?`).get(keyId, id);
  function requireEndpoint(keyId, id) {
    if (typeof id !== 'string' || !ID.test(id)) throw invalid('webhookId must be a TracePier ID.');
    const row = readRow(keyId, id);
    if (!row) throw new AppError('Webhook endpoint not found.', { code: 'WEBHOOK_NOT_FOUND', status: 404 });
    return row;
  }

  function insertEvent(keyId, type, data) {
    const id = randomUUID();
    const createdAt = now().toISOString();
    let payload = JSON.stringify({ id, type, createdAt, data });
    if (Buffer.byteLength(payload) > MAX_EVENT_BYTES) payload = JSON.stringify({ id, type, createdAt, data: { truncated: true } });
    store.db.prepare('INSERT INTO gateway_webhook_events (id, key_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)').run(id, keyId, type, payload, createdAt);
    return { id, createdAt };
  }

  function enqueue(endpointId, keyId, event, type, { retries = true } = {}) {
    const at = now().toISOString();
    const id = randomUUID();
    store.db.prepare(`
      INSERT INTO gateway_webhook_deliveries (id, endpoint_id, key_id, event_id, event_type, status, retries, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(id, endpointId, keyId, event.id, type, retries ? 1 : 0, at, at);
    return id;
  }

  // Records an event and queues one delivery per enabled endpoint that subscribes to it. Never throws:
  // a webhook problem must not fail the action that caused it.
  function emit(keyId, type, data) {
    try {
      if (!Object.hasOwn(WEBHOOK_EVENTS, type)) throw new Error(`Unknown webhook event ${type}`);
      const endpoints = store.db.prepare("SELECT id, events_json AS eventsJson FROM gateway_webhook_endpoints WHERE key_id = ? AND status = 'enabled'").all(keyId)
        .filter(({ eventsJson }) => { const events = JSON.parse(eventsJson); return events.includes('*') || events.includes(type); });
      if (!endpoints.length) return null;
      const event = insertEvent(keyId, type, data);
      for (const endpoint of endpoints) enqueue(endpoint.id, keyId, event, type);
      return event.id;
    } catch (error) {
      onError(error);
      return null;
    }
  }

  async function deliverOne(row) {
    const cancel = (code) => store.db.prepare(`
      UPDATE gateway_webhook_deliveries SET status = 'failed', last_error = ?
      WHERE id = ? AND status = 'pending' AND next_attempt_at = ?
    `).run(code, row.id, row.lease);
    const activeWorkspace = store.db.prepare('SELECT 1 FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(row.keyId);
    if (!activeWorkspace) {
      cancel('WORKSPACE_INACTIVE');
      return;
    }
    const endpoint = store.db.prepare(`
      SELECT url, secret, previous_secret AS previousSecret, previous_secret_expires_at AS previousExpiresAt, status
      FROM gateway_webhook_endpoints WHERE id = ?
    `).get(row.endpointId);
    const at = now();
    if (!endpoint || (endpoint.status !== 'enabled' && !row.test)) {
      cancel('ENDPOINT_DISABLED');
      return;
    }
    const event = store.db.prepare('SELECT payload_json AS payload FROM gateway_webhook_events WHERE id = ?').get(row.eventId);
    if (event && row.eventType === 'watch.result') {
      const state = watchDeliveryState(row.keyId, JSON.parse(event.payload).data?.watchId, row.eventType);
      if (state === 'hold') return;
      if (state === 'cancel') {
        cancel('WATCH_AUTHORIZATION_REQUIRED');
        return;
      }
    }
    const secrets = [endpoint.secret];
    if (endpoint.previousSecret && endpoint.previousExpiresAt > at.toISOString()) secrets.push(endpoint.previousSecret);
    const timestamp = Math.floor(at.getTime() / 1000);
    const headers = {
      'content-type': 'application/json', 'user-agent': 'TracePier-Webhooks/1.0',
      'tracepier-event-id': row.eventId, 'tracepier-event-type': row.eventType, 'tracepier-delivery-id': row.id,
      'tracepier-signature': signatureHeader(secrets, timestamp, event.payload),
      'nodex-event-id': row.eventId, 'nodex-event-type': row.eventType, 'nodex-delivery-id': row.id,
      'nodex-signature': signatureHeader(secrets, timestamp, event.payload),
    };
    let status = null;
    let error = null;
    try {
      ({ status } = await deliver(endpoint.url, { body: event.payload, headers }));
    } catch (failure) {
      error = failure instanceof AppError ? failure.code : 'WEBHOOK_NETWORK_ERROR';
    }
    const attempts = row.attempts + 1;
    const iso = at.toISOString();
    store.transaction(() => {
      if (status >= 200 && status < 300) {
        const outcome = store.db.prepare(`
          UPDATE gateway_webhook_deliveries SET status = 'delivered', attempts = ?, last_status = ?, last_error = NULL, delivered_at = ?
          WHERE id = ? AND status = 'pending' AND next_attempt_at = ?
        `).run(attempts, status, iso, row.id, row.lease);
        if (outcome.changes) store.db.prepare('UPDATE gateway_webhook_endpoints SET consecutive_failures = 0, last_success_at = ? WHERE id = ?').run(iso, row.endpointId);
        return;
      }
      const final = !row.retries || attempts >= MAX_ATTEMPTS || error === 'WEBHOOK_ADDRESS_BLOCKED';
      const outcome = store.db.prepare(`
        UPDATE gateway_webhook_deliveries SET status = ?, attempts = ?, last_status = ?, last_error = ?, next_attempt_at = ?
        WHERE id = ? AND status = 'pending' AND next_attempt_at = ?
      `).run(final ? 'failed' : 'pending', attempts, status, error ?? `HTTP_${status}`,
        new Date(at.getTime() + BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]).toISOString(), row.id, row.lease);
      if (!outcome.changes) return;
      const failures = store.db.prepare('UPDATE gateway_webhook_endpoints SET consecutive_failures = consecutive_failures + 1, last_failure_at = ? WHERE id = ? RETURNING consecutive_failures AS count').get(iso, row.endpointId);
      if (failures?.count >= WEBHOOK_LIMITS.disableAfterFailures) {
        store.db.prepare("UPDATE gateway_webhook_endpoints SET status = 'disabled', disabled_reason = 'REPEATED_FAILURES', updated_at = ? WHERE id = ? AND status = 'enabled'").run(iso, row.endpointId);
      }
    });
  }

  function deliveries(endpointId, limit = 20) {
    return store.db.prepare(`
      SELECT id, event_id AS eventId, event_type AS eventType, status, attempts, last_status AS lastStatus, last_error AS lastError,
        next_attempt_at AS nextAttemptAt, created_at AS createdAt, delivered_at AS deliveredAt
      FROM gateway_webhook_deliveries WHERE endpoint_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(endpointId, limit).map((row) => ({ ...row }));
  }

  return {
    events: () => Object.entries(WEBHOOK_EVENTS).map(([type, description]) => ({ type, description })),
    emit,

    list(keyId) {
      return store.db.prepare(`SELECT ${ENDPOINT_COLUMNS} FROM gateway_webhook_endpoints WHERE key_id = ? ORDER BY created_at DESC`).all(keyId).map(presentEndpoint);
    },

    get(keyId, id) {
      return { ...presentEndpoint(requireEndpoint(keyId, id)), deliveries: deliveries(id) };
    },

    create(keyId, input = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Send the endpoint as a JSON object.');
      const unknown = Object.keys(input).find((key) => !['url', 'events', 'description'].includes(key));
      if (unknown) throw invalid(`Unsupported field: ${unknown}.`);
      const url = validateWebhookUrl(input.url);
      const events = readEvents(input.events);
      const description = readDescription(input.description);
      const secret = `whsec_${randomBytes(32).toString('base64url')}`;
      const id = randomUUID();
      const at = now().toISOString();
      store.transaction(() => {
        const { count } = store.db.prepare('SELECT count(*) AS count FROM gateway_webhook_endpoints WHERE key_id = ?').get(keyId);
        if (count >= WEBHOOK_LIMITS.endpointsPerWorkspace) {
          throw new AppError(`A workspace can have ${WEBHOOK_LIMITS.endpointsPerWorkspace} webhook endpoints. Delete one first.`, { code: 'WEBHOOK_LIMIT', status: 409 });
        }
        store.db.prepare(`
          INSERT INTO gateway_webhook_endpoints (id, key_id, url, description, events_json, secret, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'enabled', ?, ?)
        `).run(id, keyId, url, description, JSON.stringify(events), secret, at, at);
      });
      return { endpoint: presentEndpoint(readRow(keyId, id)), secret };
    },

    update(keyId, id, input = {}, { audit } = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Send the change as a JSON object.');
      const unknown = Object.keys(input).find((key) => !['url', 'events', 'description'].includes(key));
      if (unknown) throw invalid(`Unsupported field: ${unknown}.`);
      const url = input.url === undefined ? undefined : validateWebhookUrl(input.url);
      const events = input.events === undefined ? undefined : JSON.stringify(readEvents(input.events));
      const description = input.description === undefined ? undefined : readDescription(input.description);
      return store.transaction(() => {
        const current = requireEndpoint(keyId, id);
        if (url !== undefined || events !== undefined || description !== undefined) {
          store.db.prepare(`
            UPDATE gateway_webhook_endpoints SET url = ?, events_json = ?, description = ?, updated_at = ? WHERE id = ?
          `).run(url ?? current.url, events ?? current.eventsJson, description === undefined ? current.description : description, now().toISOString(), id);
        }
        if (url !== undefined && url !== current.url) {
          store.db.prepare(`
            UPDATE gateway_webhook_deliveries SET status = 'failed', last_error = 'ENDPOINT_CHANGED'
            WHERE endpoint_id = ? AND status = 'pending'
          `).run(id);
        }
        audit?.();
        return presentEndpoint(readRow(keyId, id));
      });
    },

    setStatus(keyId, id, status) {
      requireEndpoint(keyId, id);
      store.db.prepare(`
        UPDATE gateway_webhook_endpoints SET status = ?, disabled_reason = ?, consecutive_failures = CASE WHEN ? = 'enabled' THEN 0 ELSE consecutive_failures END, updated_at = ? WHERE id = ?
      `).run(status, status === 'disabled' ? 'DISABLED_BY_USER' : null, status, now().toISOString(), id);
      return presentEndpoint(readRow(keyId, id));
    },

    // Issues a new secret. The old one keeps signing for 24 hours, so deliveries carry two v1 signatures meanwhile.
    rotate(keyId, id) {
      requireEndpoint(keyId, id);
      const secret = `whsec_${randomBytes(32).toString('base64url')}`;
      const at = now();
      const expires = new Date(at.getTime() + WEBHOOK_LIMITS.rotationOverlapHours * 3_600_000).toISOString();
      store.db.prepare(`
        UPDATE gateway_webhook_endpoints SET previous_secret = secret, previous_secret_expires_at = ?, secret = ?, updated_at = ? WHERE id = ?
      `).run(expires, secret, at.toISOString(), id);
      return { endpoint: presentEndpoint(readRow(keyId, id)), secret };
    },

    remove(keyId, id) {
      requireEndpoint(keyId, id);
      store.db.prepare('DELETE FROM gateway_webhook_endpoints WHERE key_id = ? AND id = ?').run(keyId, id);
      return { deleted: true };
    },

    // Sends one test.ping to this endpoint only, once and without retries, even when it is disabled.
    test(keyId, id, { sentBy = null } = {}) {
      requireEndpoint(keyId, id);
      const event = insertEvent(keyId, 'test.ping', { endpointId: id, message: 'This is a test event from TracePier.', sentBy });
      const deliveryId = enqueue(id, keyId, event, 'test.ping', { retries: false });
      return { event: { id: event.id, type: 'test.ping', createdAt: event.createdAt }, deliveryId };
    },

    // Queues the same event again for the same endpoint. The receiver sees the same TracePier-Event-Id.
    resend(keyId, id, deliveryId) {
      requireEndpoint(keyId, id);
      if (typeof deliveryId !== 'string' || !ID.test(deliveryId)) throw invalid('deliveryId must be a TracePier ID.');
      const delivery = store.db.prepare('SELECT event_id AS eventId, event_type AS eventType FROM gateway_webhook_deliveries WHERE id = ? AND endpoint_id = ? AND key_id = ?').get(deliveryId, id, keyId);
      if (!delivery) throw new AppError('Delivery not found.', { code: 'DELIVERY_NOT_FOUND', status: 404 });
      return { deliveryId: enqueue(id, keyId, { id: delivery.eventId }, delivery.eventType, { retries: false }) };
    },

    failingCount(keyId) {
      return store.db.prepare("SELECT count(*) AS count FROM gateway_webhook_endpoints WHERE key_id = ? AND status = 'enabled' AND consecutive_failures > 0").get(keyId).count;
    },

    failedDeliveriesSince(keyId, since) {
      return store.db.prepare("SELECT count(*) AS count FROM gateway_webhook_deliveries WHERE key_id = ? AND status = 'failed' AND created_at >= ?").get(keyId, since).count;
    },

    async deliverDue({ limit = 10 } = {}) {
      const rows = store.db.prepare(`
        SELECT id, key_id AS keyId, endpoint_id AS endpointId, event_id AS eventId, event_type AS eventType, attempts, retries,
          next_attempt_at AS nextAttemptAt, (event_type = 'test.ping') AS test
        FROM gateway_webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ?
          AND (event_type IN ('workspace.paused', 'workspace.resumed') OR NOT EXISTS (
            SELECT 1 FROM gateway_workspace_controls AS workspace
            WHERE workspace.key_id = gateway_webhook_deliveries.key_id AND workspace.paused_at IS NOT NULL
          ))
        ORDER BY row_number() OVER (PARTITION BY key_id ORDER BY next_attempt_at, id), next_attempt_at, id LIMIT ?
      `).all(now().toISOString(), limit);
      const batches = await dispatchWorkspaceBatch(rows, async (row) => {
        const lease = new Date(now().getTime() + 30_000).toISOString();
        const claim = store.db.prepare("UPDATE gateway_webhook_deliveries SET next_attempt_at = ? WHERE id = ? AND status = 'pending' AND attempts = ? AND next_attempt_at = ?")
          .run(lease, row.id, row.attempts, row.nextAttemptAt);
        if (claim.changes === 1) await deliverOne({ ...row, lease });
      });
      for (const batch of batches) if (batch.status === 'rejected') onError(batch.reason);
      return rows.length;
    },
  };
}
