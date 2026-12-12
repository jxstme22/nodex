import { LOW_BALANCE_MICROS } from './webhooks.mjs';
import { workspacePause } from './workspace-controls.mjs';
import { SANDBOX_PRICING_VERSION } from './gateway-store.mjs';

// The dashboard's first screen: what needs a person now, how far setup has come, and how the last 24 hours went.
const DAY_MS = 86_400_000;

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

export function workspaceAttention({ store, keyId, agentControls = null, webhooks = null }) {
  const db = store.db;
  const now = store.now();
  const nowIso = now.toISOString();
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const pause = workspacePause(store, keyId);
  const count = (sql, ...params) => db.prepare(sql).get(...params).count;

  const pendingApprovals = agentControls?.pendingCount(keyId) ?? 0;
  const failingWebhooks = webhooks?.failingCount(keyId) ?? 0;
  const { availableMicros } = store.getBalance(keyId);
  const pausedKeys = count('SELECT count(*) AS count FROM gateway_integration_keys WHERE key_id = ? AND revoked_at IS NULL AND paused_at IS NOT NULL', keyId);
  const expiringKeys = count(`
    SELECT count(*) AS count FROM gateway_integration_keys WHERE key_id = ? AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at > ? AND expires_at <= ?
  `, keyId, nowIso, new Date(now.getTime() + 7 * DAY_MS).toISOString());
  const stoppedWatches = count("SELECT count(*) AS count FROM gateway_watches WHERE key_id = ? AND status = 'paused' AND coalesce(pause_reason, '') <> 'PAUSED_BY_USER'", keyId);

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const items = [
    pause.paused && { id: 'workspace-paused', severity: 'critical', count: 1, title: 'Every API key is paused by the kill switch', detail: pause.reason, action: 'Resume', target: 'controls' },
    pendingApprovals && { id: 'approvals', severity: 'action', count: pendingApprovals, title: `${plural(pendingApprovals, 'agent request', 'agent requests')} waiting for approval`, action: 'Review', target: 'approvals' },
    failingWebhooks && { id: 'webhooks', severity: 'warning', count: failingWebhooks, title: `${plural(failingWebhooks, 'webhook endpoint', 'webhook endpoints')} failing`, action: 'Fix', target: 'controls' },
    availableMicros < LOW_BALANCE_MICROS && { id: 'balance', severity: 'warning', count: 1, title: 'Balance is below $0.50', action: 'Add funds', target: 'wallet' },
    stoppedWatches && { id: 'watches', severity: 'warning', count: stoppedWatches, title: `${plural(stoppedWatches, 'watch', 'watches')} stopped after errors`, action: 'Review', target: 'guardrails' },
    pausedKeys && { id: 'paused-keys', severity: 'info', count: pausedKeys, title: `${plural(pausedKeys, 'API key is', 'API keys are')} paused`, action: 'Review', target: 'keys' },
    expiringKeys && { id: 'expiring-keys', severity: 'info', count: expiringKeys, title: `${plural(expiringKeys, 'API key expires', 'API keys expire')} within 7 days`, action: 'Rotate', target: 'keys' },
  ].filter(Boolean);

  const activeKey = 'revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)';
  const steps = [
    { id: 'key', title: 'Create an API key', target: 'keys', done: count(`SELECT count(*) AS count FROM gateway_integration_keys WHERE key_id = ? AND ${activeKey}`, keyId, nowIso) > 0 },
    { id: 'connect', title: 'Connect an assistant or app', target: 'resources', done: count('SELECT count(*) AS count FROM gateway_integration_keys WHERE key_id = ? AND last_used_at IS NOT NULL', keyId) > 0 },
    { id: 'first-playbook', title: 'Run a Playbook', target: 'tools', done: count("SELECT count(*) AS count FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id WHERE run.key_id = ? AND quote.tool_id LIKE 'pb.%'", keyId) > 0 },
    { id: 'agent-key', title: 'Give an agent its own key with a daily limit', target: 'keys', done: count(`SELECT count(*) AS count FROM gateway_integration_keys WHERE key_id = ? AND kind = 'agent' AND daily_action_limit_micros IS NOT NULL AND ${activeKey}`, keyId, nowIso) > 0 },
    { id: 'budget', title: 'Set a spending budget', target: 'budgets', done: count('SELECT count(*) AS count FROM gateway_customer_budgets WHERE key_id = ? AND (daily_limit_micros IS NOT NULL OR per_call_limit_micros IS NOT NULL)', keyId) > 0 },
    { id: 'policy', title: 'Save a Guard policy', target: 'guardrails', done: count('SELECT count(*) AS count FROM gateway_policy_versions WHERE key_id = ?', keyId) > 0 },
    { id: 'webhook', title: 'Add a webhook endpoint', target: 'controls', done: count('SELECT count(*) AS count FROM gateway_webhook_endpoints WHERE key_id = ?', keyId) > 0 },
  ];

  const runs = db.prepare(`
    SELECT run.status, run.started_at AS startedAt, run.finished_at AS finishedAt, quote.pricing_version AS pricingVersion
    FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
    WHERE run.key_id = ? AND run.started_at >= ? ORDER BY run.started_at DESC LIMIT 5000
  `).all(keyId, since);
  const finished = runs.filter(({ finishedAt }) => finishedAt);
  const failed = runs.filter(({ status }) => ['failed', 'abandoned'].includes(status)).length;
  const actions = db.prepare('SELECT status, count(*) AS count FROM gateway_agent_actions WHERE key_id = ? AND created_at >= ? GROUP BY status').all(keyId, since);
  const byStatus = Object.fromEntries(actions.map(({ status, count: total }) => [status, total]));

  return {
    pause,
    items,
    setup: { done: steps.filter(({ done }) => done).length, total: steps.length, steps },
    health: {
      windowHours: 24,
      runs: runs.length,
      testRuns: runs.filter(({ pricingVersion }) => pricingVersion === SANDBOX_PRICING_VERSION).length,
      failedRuns: failed,
      errorRatePct: runs.length ? Math.round((failed / runs.length) * 10_000) / 100 : 0,
      medianRunMs: median(finished.map(({ startedAt, finishedAt }) => Date.parse(finishedAt) - Date.parse(startedAt))),
      guard: {
        allowed: byStatus.cleared ?? 0,
        sentToReview: (byStatus.pending ?? 0) + (byStatus.approved ?? 0) + (byStatus.denied ?? 0) + (byStatus.expired ?? 0),
        denied: byStatus.refused ?? 0,
      },
      failedWebhookDeliveries: webhooks?.failedDeliveriesSince(keyId, since) ?? 0,
    },
  };
}
