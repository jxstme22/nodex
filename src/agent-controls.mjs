import { randomUUID } from 'node:crypto';
import { APPROVAL_DOMAIN } from './attestations.mjs';
import { AppError } from './errors.mjs';
import { hasScope } from './key-scopes.mjs';
import { assertWorkspaceActive, recordAudit } from './workspace-controls.mjs';

// Agent allowance and human approvals for Agent Guard.
//
// An agent key can carry a daily limit: the USD value of the actions Guard clears for it per UTC day,
// valued from the Playbook evidence (CoinGecko reference prices). An action that would go over the limit
// is denied. An action above the approval threshold, or any review verdict, opens an approval request
// that a person decides in the dashboard (or with a live secret key that is not the requester). Approving
// returns a signed approval bound to the exact action the agent asked about.
export const APPROVAL_TTL_MS = 30 * 60_000;
const ORDER = ['allow', 'review', 'deny'];
const ID = /^[a-f0-9-]{36}$/;
const usd = (micros) => `$${(micros / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function initializeAgentControls(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_agent_actions (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_paid_runs(id),
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      integration_key_id TEXT,
      action TEXT,
      value_micros INTEGER,
      counted_micros INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('cleared', 'pending', 'approved', 'denied', 'expired', 'refused')),
      day TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_agent_actions_key_day ON gateway_agent_actions(integration_key_id, day);

    CREATE TABLE IF NOT EXISTS gateway_approvals (
      id TEXT PRIMARY KEY NOT NULL,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      run_id TEXT NOT NULL UNIQUE REFERENCES gateway_paid_runs(id),
      integration_key_id TEXT,
      requester_label TEXT,
      input_hash TEXT,
      action TEXT,
      mode TEXT NOT NULL DEFAULT 'live',
      value_micros INTEGER,
      summary_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT,
      decided_by TEXT,
      note TEXT,
      attestation_json TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_approvals_key_status ON gateway_approvals(key_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS gateway_approvals_due ON gateway_approvals(status, expires_at);
  `);
}

// The USD value of the action, from the evidence of the Playbook Guard ran. null when it could not be measured.
export function actionValueUsd(result) {
  const summary = result?.data?.summary;
  const raw = result?.data?.guard?.action === 'transfer' ? summary?.valueUsd : summary?.valuation?.inputValueUsd;
  // Pre-trade reports values as decimal strings so they keep their precision.
  const value = typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

const KNOWN_INPUTS = {
  So11111111111111111111111111111111111111112: ['SOL', 9],
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: ['USDC', 6],
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: ['USDT', 6],
};
const short = (address) => (typeof address === 'string' && address.length > 12 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address ?? '?');

// One plain line a person can read before approving: what the agent wants to do, in tokens.
export function describeAction(data) {
  const subject = data?.subject ?? {};
  const summary = data?.summary ?? {};
  const action = data?.guard?.action;
  if (action === 'transfer') {
    const symbol = summary.token?.symbol ?? (subject.asset === 'SOL' || !subject.asset ? 'SOL' : short(subject.asset));
    return `Send ${subject.amount ?? 'an amount of'} ${symbol} to ${short(subject.recipient)}`;
  }
  if (action === 'swap') {
    const known = KNOWN_INPUTS[subject.inputMint];
    const value = Number(summary.valuation?.inputValueUsd);
    const amount = known && subject.amount ? `${(Number(subject.amount) / 10 ** known[1]).toLocaleString('en-US', { maximumFractionDigits: known[1] })} ${known[0]}`
      : `${Number.isFinite(value) ? `$${value.toFixed(2)} of ` : ''}${short(subject.inputMint)}`;
    const output = summary.outputToken?.token?.symbol ?? short(subject.outputMint);
    const out = Number(summary.trade?.outAmount) / 10 ** summary.outputToken?.token?.decimals;
    return `Swap ${amount} for ${Number.isFinite(out) ? `about ${out.toLocaleString('en-US', { maximumFractionDigits: 2 })} ` : ''}${output}`;
  }
  if (action === 'sign') return 'Sign a Solana transaction';
  return null;
}

function utcDay(date) {
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return { day: new Date(start).toISOString().slice(0, 10), resetsAt: new Date(start + 86_400_000).toISOString() };
}

function requesterIdentity(credential) {
  if (credential?.integrationKeyId) return credential.integrationKeyId;
  return credential?.kind ? `ledger:${credential.id}` : 'dashboard';
}

const APPROVAL_COLUMNS = `id, run_id AS runId, integration_key_id AS integrationKeyId, requester_label AS requesterLabel, input_hash AS inputHash,
  action, mode, value_micros AS valueMicros, summary_json AS summaryJson, status, created_at AS createdAt, expires_at AS expiresAt,
  decided_at AS decidedAt, decided_by AS decidedBy, note, attestation_json AS attestationJson`;

function presentApproval(row) {
  if (!row) return null;
  const { summaryJson, attestationJson, integrationKeyId, requesterLabel, ...approval } = row;
  return {
    ...approval,
    requester: { keyId: integrationKeyId, label: requesterLabel },
    summary: JSON.parse(summaryJson),
    attestation: attestationJson ? JSON.parse(attestationJson) : null,
  };
}

export function createAgentControls({ store, attestor = null, emit = () => {}, now = () => store.now() }) {
  function spentToday(integrationKeyId, day) {
    return store.db.prepare(`
      SELECT coalesce(sum(counted_micros), 0) AS spent FROM gateway_agent_actions
      WHERE integration_key_id = ? AND day = ? AND status IN ('cleared', 'approved')
    `).get(integrationKeyId, day).spent;
  }

  function expireDue(keyId) {
    const at = now().toISOString();
    const due = store.db.prepare(`
      SELECT ${APPROVAL_COLUMNS}, key_id AS keyId FROM gateway_approvals WHERE status = 'pending' AND expires_at <= ? ${keyId ? 'AND key_id = ?' : ''} LIMIT 100
    `).all(...(keyId ? [at, keyId] : [at]));
    for (const row of due) {
      const changed = store.db.prepare("UPDATE gateway_approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'").run(at, row.id);
      if (!changed.changes) continue;
      store.db.prepare("UPDATE gateway_agent_actions SET status = 'expired' WHERE run_id = ? AND status = 'pending'").run(row.runId);
      emit(row.keyId, 'approval.expired', { approvalId: row.id, runId: row.runId, action: row.action, mode: row.mode, expiredAt: at });
    }
    return due.length;
  }

  function readApproval(keyId, credential, id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new AppError('approvalId must be a TracePier ID.', { code: 'INVALID_ARGUMENT', status: 400 });
    expireDue(keyId);
    const row = store.db.prepare(`SELECT ${APPROVAL_COLUMNS} FROM gateway_approvals WHERE key_id = ? AND id = ?`).get(keyId, id);
    // An agent key sees only the requests it made.
    if (!row || (credential?.kind === 'agent' && row.integrationKeyId !== credential.integrationKeyId)) {
      throw new AppError('Approval request not found.', { code: 'APPROVAL_NOT_FOUND', status: 404 });
    }
    return row;
  }

  function allowance(credential, at = now()) {
    if (credential?.kind !== 'agent') return null;
    const { day, resetsAt } = utcDay(at);
    const dailyLimitMicros = credential.dailyActionLimitMicros ?? null;
    const spent = spentToday(credential.integrationKeyId, day);
    return {
      keyId: credential.integrationKeyId, name: credential.label ?? null, mode: credential.mode,
      dailyLimitMicros, spentTodayMicros: spent,
      remainingMicros: dailyLimitMicros === null ? null : Math.max(dailyLimitMicros - spent, 0),
      approvalAboveMicros: credential.approvalAboveMicros ?? null, day, resetsAt,
    };
  }

  function activeRequester(keyId, integrationKeyId, mode, at) {
    assertWorkspaceActive(store, keyId);
    const ledgerActive = store.db.prepare('SELECT 1 FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(keyId);
    const key = integrationKeyId ? store.getIntegrationKey(keyId, integrationKeyId) : null;
    if (!ledgerActive || (integrationKeyId && (!key || key.revokedAt || key.pausedAt ||
        (key.expiresAt && key.expiresAt <= at.toISOString()) || key.mode !== mode || !hasScope(key, 'guard:run')))) {
      throw new AppError('The requesting key cannot run Agent Guard. Run a new check with an active key.', {
        code: 'APPROVAL_REQUESTER_INACTIVE', status: 409,
      });
    }
    return key && { ...key, integrationKeyId };
  }

  return {
    allowance,
    expireDue: () => expireDue(null),

    // Called by billing after Guard computed its verdict and before the run is settled, so the final
    // decision (with the agent allowance and the approval ID) sits inside the signed result.
    applyToGuard({ keyId, credential, runId, inputHash, result, decision, mode = 'live', inTransaction = false }) {
      const fromKey = Boolean(credential?.kind);
      if (!fromKey || !['complete', 'partial'].includes(result?.status)) return decision;
      const action = result?.data?.guard?.action ?? null;
      const valueUsd = actionValueUsd(result);
      const measuredMicros = valueUsd === null ? null : Math.round(valueUsd * 1_000_000);
      const valueMicros = Number.isSafeInteger(measuredMicros) ? measuredMicros : null;
      const completeDecision = () => {
        const at = now();
        const added = [];
        let requesterKey;
        try {
          requesterKey = activeRequester(keyId, credential.integrationKeyId, mode, at);
        } catch (error) {
          if (!['APPROVAL_REQUESTER_INACTIVE', 'WORKSPACE_PAUSED'].includes(error?.code)) throw error;
          added.push({ ruleId: 'guard-requester-inactive', action: 'block', reason: error.message });
        }
        const limits = allowance(requesterKey, at);
        if (limits?.dailyLimitMicros != null && decision.verdict !== 'deny') {
          if (valueMicros === null) {
            added.push({ ruleId: 'agent-value-unknown', action: 'warn', reason: "The action's USD value could not be measured, so it cannot be counted against the agent's daily limit." });
          } else if (valueMicros > limits.remainingMicros) {
            added.push({ ruleId: 'agent-daily-limit', action: 'block', reason: `This ${usd(valueMicros)} action would go over the agent's daily limit of ${usd(limits.dailyLimitMicros)}: ${usd(limits.remainingMicros)} left until ${limits.resetsAt}.` });
          }
        }
        if (limits?.approvalAboveMicros != null && decision.verdict !== 'deny' && valueMicros !== null && valueMicros > limits.approvalAboveMicros
            && !added.some(({ action: kind }) => kind === 'block')) {
          added.push({ ruleId: 'agent-approval-threshold', action: 'warn', reason: `Actions above ${usd(limits.approvalAboveMicros)} need a person's approval.` });
        }
        const agentVerdict = added.some(({ action: kind }) => kind === 'block') ? 'deny' : added.length ? 'review' : 'allow';
        const verdict = ORDER[Math.max(ORDER.indexOf(decision.verdict), ORDER.indexOf(agentVerdict))];
        const matched = [...decision.matched, ...added];
        const { day } = utcDay(at);
        const status = verdict === 'allow' ? 'cleared' : verdict === 'deny' ? 'refused' : 'pending';
        store.db.prepare(`
          INSERT INTO gateway_agent_actions (run_id, key_id, integration_key_id, action, value_micros, counted_micros, status, day, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id) DO NOTHING
        `).run(runId, keyId, credential.integrationKeyId ?? null, action, valueMicros, verdict === 'allow' ? valueMicros ?? 0 : 0, status, day, at.toISOString());
        const final = {
          ...decision, verdict, reasons: matched.length ? matched.map(({ reason }) => reason) : decision.reasons, matched,
          ...(limits && { agent: { ...limits, actionValueMicros: valueMicros } }),
        };
        const requester = { keyId: credential.integrationKeyId ?? null, label: credential.label ?? credential.name ?? null };
        if (verdict === 'review') {
          const approval = { id: randomUUID(), status: 'pending', expiresAt: new Date(at.getTime() + APPROVAL_TTL_MS).toISOString() };
          const data = result.data;
          const summary = {
            action, description: describeAction(data), delegate: data.guard?.delegate?.id ?? null, subject: data.subject ?? null, riskLevel: data.riskLevel ?? null,
            valueUsd, reasons: final.reasons,
            signals: (data.signals ?? []).filter(({ severity }) => !['ok', 'info'].includes(severity)).slice(0, 8).map(({ id, severity, title }) => ({ id, severity, title })),
          };
          store.db.prepare(`
            INSERT INTO gateway_approvals (id, key_id, run_id, integration_key_id, requester_label, input_hash, action, mode, value_micros, summary_json, status, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
          `).run(approval.id, keyId, runId, requester.keyId, requester.label, inputHash ?? null, action, mode, valueMicros,
            JSON.stringify(summary), at.toISOString(), approval.expiresAt);
          final.approval = approval;
          emit(keyId, 'approval.requested', { approvalId: approval.id, runId, action, valueUsd, reasons: final.reasons, requester, mode, expiresAt: approval.expiresAt });
        } else if (verdict === 'deny') {
          emit(keyId, 'guard.denied', { runId, action, valueUsd, reasons: final.reasons, requester, mode });
        }
        return final;
      };
      return inTransaction ? completeDecision() : store.transaction(completeDecision);
    },

    getApproval(keyId, credential, id) {
      return presentApproval(readApproval(keyId, credential, id));
    },

    approvalForRun(keyId, runId) {
      expireDue(keyId);
      return presentApproval(store.db.prepare(`SELECT ${APPROVAL_COLUMNS} FROM gateway_approvals WHERE key_id = ? AND run_id = ?`).get(keyId, runId));
    },

    listApprovals(keyId, credential, { status, limit = 20 } = {}) {
      if (status !== undefined && !['pending', 'approved', 'denied', 'expired'].includes(status)) {
        throw new AppError('status must be pending, approved, denied, or expired.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20;
      expireDue(keyId);
      const own = credential?.kind === 'agent';
      return store.db.prepare(`
        SELECT ${APPROVAL_COLUMNS} FROM gateway_approvals WHERE key_id = ?
          ${status ? 'AND status = ?' : ''} ${own ? 'AND integration_key_id = ?' : ''}
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      `).all(keyId, ...(status ? [status] : []), ...(own ? [credential.integrationKeyId] : []), bounded).map(presentApproval);
    },

    pendingCount(keyId) {
      expireDue(keyId);
      return store.db.prepare("SELECT count(*) AS count FROM gateway_approvals WHERE key_id = ? AND status = 'pending'").get(keyId).count;
    },

    // approve or deny. The key that asked can never decide its own request.
    decide(keyId, credential, id, input = {}, { actor = 'dashboard' } = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !['decision', 'note'].includes(key))) {
        throw new AppError('Send { "decision": "approve" | "deny", "note": "..." }.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      if (!['approve', 'deny'].includes(input.decision)) throw new AppError('decision must be approve or deny.', { code: 'INVALID_ARGUMENT', status: 400 });
      if (input.note !== undefined && input.note !== null && (typeof input.note !== 'string' || input.note.length > 500)) {
        throw new AppError('note must be text of at most 500 characters.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const row = readApproval(keyId, credential, id);
      const requester = row.integrationKeyId ?? `ledger:${keyId}`;
      if (requesterIdentity(credential) === requester) {
        throw new AppError('The key that asked for approval cannot decide it.', { code: 'APPROVER_IS_REQUESTER', status: 403 });
      }
      const status = input.decision === 'approve' ? 'approved' : 'denied';
      if (row.status !== 'pending') {
        if (row.status === status) return presentApproval(row);
        throw new AppError(`This request is already ${row.status}.`, { code: 'APPROVAL_ALREADY_DECIDED', status: 409, details: { status: row.status } });
      }
      const decidedBy = String(actor).slice(0, 160);
      const changed = store.transaction(() => {
        const current = store.db.prepare('SELECT status FROM gateway_approvals WHERE key_id = ? AND id = ?').get(keyId, row.id);
        if (current?.status === status) return false;
        if (current?.status !== 'pending') {
          throw new AppError('This request was decided meanwhile.', { code: 'APPROVAL_ALREADY_DECIDED', status: 409 });
        }
        const at = now();
        const decidedAt = at.toISOString();
        const { day } = utcDay(at);
        if (row.expiresAt <= decidedAt) {
          throw new AppError('This request is already expired.', { code: 'APPROVAL_ALREADY_DECIDED', status: 409, details: { status: 'expired' } });
        }
        if (status === 'approved') {
          const requesterKey = activeRequester(keyId, row.integrationKeyId, row.mode, at);
          const run = store.db.prepare('SELECT status FROM gateway_paid_runs WHERE id = ? AND key_id = ?').get(row.runId, keyId);
          if (!['complete', 'partial'].includes(run?.status)) {
            throw new AppError('The Guard run did not finish with usable evidence.', { code: 'APPROVAL_RUN_UNAVAILABLE', status: 409 });
          }
          const limits = allowance(requesterKey, at);
          if (limits?.dailyLimitMicros != null && (row.valueMicros === null || row.valueMicros > limits.remainingMicros)) {
            throw new AppError('The action cannot be counted within the requesting agent’s current daily limit.', {
              code: 'AGENT_DAILY_LIMIT', status: 409,
              details: { remainingMicros: limits.remainingMicros, resetsAt: limits.resetsAt },
            });
          }
        }
        const attestation = attestor?.attest({
          approvalId: row.id, runId: row.runId, inputHash: row.inputHash, action: row.action, mode: row.mode,
          requesterKeyId: row.integrationKeyId, decision: status, verdict: status === 'approved' ? 'allow' : 'deny',
          actionValueMicros: row.valueMicros, decidedAt, decidedBy,
        }, decidedAt, APPROVAL_DOMAIN) ?? null;
        store.db.prepare(`
          UPDATE gateway_approvals SET status = ?, decided_at = ?, decided_by = ?, note = ?, attestation_json = ? WHERE id = ? AND status = 'pending'
        `).run(status, decidedAt, decidedBy, input.note?.trim() || null, attestation && JSON.stringify(attestation), row.id);
        const action = store.db.prepare(`
          UPDATE gateway_agent_actions SET status = ?, counted_micros = CASE WHEN ? = 'approved' THEN coalesce(value_micros, 0) ELSE 0 END,
            day = CASE WHEN ? = 'approved' THEN ? ELSE day END WHERE run_id = ? AND key_id = ? AND status = 'pending'
        `).run(status, status, status, day, row.runId, keyId);
        if (status === 'approved' && !action.changes) {
          throw new AppError('The Guard action is no longer pending.', { code: 'APPROVAL_RUN_UNAVAILABLE', status: 409 });
        }
        recordAudit(store, keyId, { actor: decidedBy, action: `approval.${status}`, target: row.id, details: { runId: row.runId, action: row.action, valueMicros: row.valueMicros } });
        return true;
      });
      const decided = presentApproval(store.db.prepare(`SELECT ${APPROVAL_COLUMNS} FROM gateway_approvals WHERE id = ?`).get(row.id));
      if (changed) emit(keyId, 'approval.decided', {
        approvalId: decided.id, runId: decided.runId, status, action: decided.action, mode: decided.mode,
        decidedAt: decided.decidedAt, decidedBy, note: decided.note, attestation: decided.attestation,
      });
      return decided;
    },

    // Recent agent actions for the dashboard: what each agent key asked, its value, and the outcome.
    recentActions(keyId, { limit = 20 } = {}) {
      return store.db.prepare(`
        SELECT action.run_id AS runId, action.integration_key_id AS keyId, integration.label AS keyLabel, action.action,
          action.value_micros AS valueMicros, action.counted_micros AS countedMicros, action.status, action.created_at AS createdAt
        FROM gateway_agent_actions AS action LEFT JOIN gateway_integration_keys AS integration ON integration.id = action.integration_key_id
        WHERE action.key_id = ? ORDER BY action.created_at DESC, action.rowid DESC LIMIT ?
      `).all(keyId, Math.min(Math.max(limit, 1), 100)).map((row) => ({ ...row }));
    },
  };
}
