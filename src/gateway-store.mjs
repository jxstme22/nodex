import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CUSTOMER_SESSION_MAX_AGE, CUSTOMER_SESSION_PATTERN } from './customer-account.mjs';
import { assertCustomerRunBudget, initializeCustomerControls } from './customer-controls.mjs';
import { initializeAttestations } from './attestations.mjs';
import { initializePolicies } from './policies.mjs';
import { initializeHistory } from './run-history.mjs';
import { initializeWatches } from './watches.mjs';
import { AppError } from './errors.mjs';
import { normalizeScopes, requireScope } from './key-scopes.mjs';
import { addMissingColumns, assertWorkspaceActive, initializeWorkspaceControls } from './workspace-controls.mjs';
import { initializeWebhooks } from './webhooks.mjs';
import { initializeAgentControls } from './agent-controls.mjs';
import { initializeOAuth } from './oauth.mjs';

const invalidKey = () => new AppError('A valid TracePier bearer key is required.', {
  code: 'INVALID_GATEWAY_KEY', status: 401,
});
const invalidSession = () => new AppError('Sign in to continue.', {
  code: 'INVALID_CUSTOMER_SESSION', status: 401,
});

function keyHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Preserve the existing non-null account schema for identities without a verified email.
// A colon-prefixed key cannot pass email normalization and is never returned to the browser.
const PRIVY_ACCOUNT_KEY_PREFIX = 'privy:';
const publicAccountEmail = (email) => email && !email.startsWith(PRIVY_ACCOUNT_KEY_PREFIX) ? { email } : {};

function currentWindow(now) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1)).toISOString(),
    end: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
  };
}

const MAX_MICROS = Number.MAX_SAFE_INTEGER;
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVITY_ZERO = Object.freeze({
  attemptedProviderCalls: 0, successfulProviderCalls: 0, failedProviderCalls: 0,
  pendingProviderCalls: 0, runs: 0, chargedMicros: 0,
});
const MAX_RESULT_BYTES = 1024 * 1024;
const RECOVERY_DELAY_MS = 5 * 60_000;
const MAX_ACTIVE_INTEGRATION_KEYS = 20;
const MAX_RETAINED_INTEGRATION_KEYS = 100;
const MAX_CUSTOMER_SESSIONS = 20;
const MAX_PENDING_CUSTOMER_QUOTES = 50;
const AUTH_ATTEMPT_WINDOW_MS = 15 * 60_000;
const AUTH_ATTEMPT_CLEANUP_MS = 60_000;
const TERMINAL_RUN_STATUSES = new Set(['complete', 'partial', 'failed']);

const QUOTE_COLUMNS = `id, key_id AS keyId, tool_id AS toolId, input_hash AS inputHash,
  max_provider_calls AS maxProviderCalls, max_cost_micros AS maxCostMicros, price_micros AS priceMicros,
  pricing_version AS pricingVersion, created_at AS createdAt, expires_at AS expiresAt`;
const RUN_COLUMNS = `run.id, run.quote_id AS quoteId, quote.tool_id AS toolId,
  quote.max_provider_calls AS maxProviderCalls, quote.max_cost_micros AS maxCostMicros,
  quote.price_micros AS priceMicros, quote.pricing_version AS pricingVersion,
  run.status, run.charged_micros AS chargedMicros, run.http_status AS httpStatus,
  run.started_at AS startedAt, run.finished_at AS finishedAt, run.result_omitted AS resultOmitted`;
const TOPUP_COLUMNS = `id, network, recipient, mint, amount_micros AS amountMicros,
  created_at AS createdAt, expires_at AS expiresAt, signature, paid_at AS paidAt`;
const INTEGRATION_KEY_COLUMNS = `id, label, masked_key AS maskedKey, created_at AS createdAt,
  expires_at AS expiresAt, revoked_at AS revokedAt, last_used_at AS lastUsedAt, kind, mode, scopes_json AS scopesJson,
  paused_at AS pausedAt, pause_reason AS pauseReason, daily_action_limit_micros AS dailyActionLimitMicros,
  approval_above_micros AS approvalAboveMicros, oauth_client_id AS oauthClientId`;
// Pseudo pricing version for test-key runs: zero price, sandbox data, never charged.
export const SANDBOX_PRICING_VERSION = 'sandbox';
const MAX_SANDBOX_RUNS_PER_DAY = 200;

function integrationKeyRecord(row) {
  if (!row) return null;
  const { scopesJson, oauthClientId, ...key } = row;
  return { ...key, scopes: scopesJson ? JSON.parse(scopesJson) : null, ...(oauthClientId && { oauthClientId }) };
}

function checkOptionalMicros(value, name) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000_000) {
    throw new AppError(`${name} must be whole USD micros or null.`, { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return value;
}

function checkText(value, name, maxLength = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new AppError(`${name} must contain between 1 and ${maxLength} characters.`, { code: 'INVALID_ARGUMENT', status: 400 });
  }
}

function checkMicros(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new AppError(`${name} must be a safe integer of at least ${minimum} USD micros.`, { code: 'INVALID_ARGUMENT', status: 400 });
  }
}

function serializeResult(result) {
  const json = result == null ? null : JSON.stringify(result);
  const omitted = json != null && Buffer.byteLength(json) > MAX_RESULT_BYTES;
  return { json: omitted ? null : json ?? null, omitted };
}

function runRecord(row) {
  if (!row) return null;
  const { resultJson, ...fields } = row;
  return {
    ...fields,
    state: fields.status,
    createdAt: fields.startedAt,
    resultOmitted: Boolean(fields.resultOmitted),
    ...(resultJson !== undefined && { result: JSON.parse(resultJson) }),
  };
}

export class GatewayStore {
  #sessionAuthorizations = new WeakMap();
  #lastAuthAttemptCleanup = -Infinity;
  #allowTestKeys;

  constructor(path, { now = () => new Date(), resultTtlSeconds = 0, allowTestKeys = false } = {}) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, 'a', 0o600));
    }
    this.now = now;
    this.#allowTestKeys = allowTestKeys === true;
    this.resultTtlSeconds = resultTtlSeconds;
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS gateway_keys (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT UNIQUE NOT NULL,
          monthly_limit INTEGER NOT NULL CHECK (monthly_limit > 0),
          revoked_at TEXT
        );

        CREATE TABLE IF NOT EXISTS gateway_accounts (
          key_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_keys(id),
          email TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_integration_keys (
          id TEXT PRIMARY KEY NOT NULL,
          key_id TEXT NOT NULL REFERENCES gateway_accounts(key_id),
          label TEXT NOT NULL,
          token_hash TEXT UNIQUE NOT NULL,
          masked_key TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT CHECK (expires_at > created_at),
          revoked_at TEXT,
          last_used_at TEXT
        ) STRICT;

        CREATE INDEX IF NOT EXISTS gateway_integration_keys_account_created
          ON gateway_integration_keys(key_id, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS gateway_integration_keys_active
          ON gateway_integration_keys(key_id, expires_at) WHERE revoked_at IS NULL;

        CREATE TABLE IF NOT EXISTS gateway_auth_attempts (
          bucket_key TEXT PRIMARY KEY NOT NULL,
          attempt_count INTEGER NOT NULL CHECK (attempt_count > 0),
          expires_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS gateway_auth_attempts_expiry ON gateway_auth_attempts(expires_at);

        CREATE TABLE IF NOT EXISTS gateway_customer_sessions (
          token_hash TEXT PRIMARY KEY NOT NULL,
          key_id TEXT NOT NULL REFERENCES gateway_keys(id),
          expires_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS gateway_customer_sessions_expiry
          ON gateway_customer_sessions(expires_at);
        CREATE INDEX IF NOT EXISTS gateway_customer_sessions_account
          ON gateway_customer_sessions(key_id, expires_at DESC);

        CREATE TABLE IF NOT EXISTS gateway_privy_identities (
          app_id TEXT NOT NULL,
          subject TEXT NOT NULL,
          key_id TEXT UNIQUE NOT NULL REFERENCES gateway_accounts(key_id),
          PRIMARY KEY (app_id, subject)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_privy_sessions (
          token_hash TEXT PRIMARY KEY NOT NULL REFERENCES gateway_customer_sessions(token_hash) ON DELETE CASCADE,
          app_id TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_calls (
          id INTEGER PRIMARY KEY,
          key_id TEXT NOT NULL REFERENCES gateway_keys(id),
          provider TEXT NOT NULL,
          operation TEXT NOT NULL,
          run_id TEXT NOT NULL,
          attempted_at TEXT NOT NULL,
          window_start TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'success', 'failed'))
        );

        CREATE INDEX IF NOT EXISTS gateway_calls_key_window
          ON gateway_calls(key_id, window_start);

        CREATE INDEX IF NOT EXISTS gateway_calls_key_run
          ON gateway_calls(key_id, run_id);

        CREATE INDEX IF NOT EXISTS gateway_calls_key_attempted
          ON gateway_calls(key_id, attempted_at);

        CREATE INDEX IF NOT EXISTS gateway_calls_rankings_window
          ON gateway_calls(attempted_at) WHERE status = 'success';

        CREATE TABLE IF NOT EXISTS gateway_balances (
          key_id TEXT PRIMARY KEY REFERENCES gateway_keys(id),
          available_micros INTEGER NOT NULL DEFAULT 0 CHECK (available_micros >= 0),
          reserved_micros INTEGER NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
          CHECK (available_micros <= ${MAX_MICROS} - reserved_micros)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_quotes (
          id TEXT PRIMARY KEY,
          key_id TEXT NOT NULL REFERENCES gateway_keys(id),
          tool_id TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          max_provider_calls INTEGER NOT NULL CHECK (max_provider_calls BETWEEN 0 AND 50),
          max_cost_micros INTEGER NOT NULL CHECK (max_cost_micros BETWEEN 0 AND ${MAX_MICROS}),
          price_micros INTEGER NOT NULL CHECK (price_micros BETWEEN 0 AND max_cost_micros),
          pricing_version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL CHECK (expires_at > created_at)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_paid_runs (
          id TEXT PRIMARY KEY,
          key_id TEXT NOT NULL REFERENCES gateway_keys(id),
          quote_id TEXT NOT NULL UNIQUE REFERENCES gateway_quotes(id),
          idempotency_key TEXT NOT NULL,
          guard_principal TEXT,
          status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'partial', 'failed', 'abandoned')),
          charged_micros INTEGER,
          http_status INTEGER,
          result_json TEXT,
          result_omitted INTEGER NOT NULL DEFAULT 0 CHECK (result_omitted IN (0, 1)),
          started_at TEXT NOT NULL,
          finished_at TEXT,
          UNIQUE (key_id, idempotency_key)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_quote_plans (
          quote_id TEXT PRIMARY KEY REFERENCES gateway_quotes(id),
          plan_json TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_pending_customer_quotes (
          quote_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_quotes(id) ON DELETE CASCADE,
          key_id TEXT NOT NULL REFERENCES gateway_accounts(key_id),
          expires_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS gateway_pending_customer_quotes_account
          ON gateway_pending_customer_quotes(key_id, expires_at);

        CREATE INDEX IF NOT EXISTS gateway_paid_runs_history
          ON gateway_paid_runs(key_id, started_at DESC, id DESC);

        CREATE INDEX IF NOT EXISTS gateway_paid_runs_key_finished
          ON gateway_paid_runs(key_id, finished_at) WHERE finished_at IS NOT NULL;

        CREATE TABLE IF NOT EXISTS gateway_balance_events (
          id INTEGER PRIMARY KEY,
          key_id TEXT NOT NULL REFERENCES gateway_keys(id),
          run_id TEXT REFERENCES gateway_paid_runs(id),
          reference TEXT UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('credit', 'reserve', 'settle')),
          available_delta_micros INTEGER NOT NULL,
          reserved_delta_micros INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (run_id, kind),
          CHECK ((kind = 'credit' AND reference IS NOT NULL AND run_id IS NULL)
            OR (kind <> 'credit' AND reference IS NULL AND run_id IS NOT NULL))
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_funding_network (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          network TEXT NOT NULL CHECK (network IN ('devnet', 'mainnet-beta'))
        ) STRICT;

        CREATE TABLE IF NOT EXISTS gateway_topups (
          id TEXT PRIMARY KEY,
          key_id TEXT NOT NULL REFERENCES gateway_keys(id),
          network TEXT NOT NULL CHECK (network IN ('devnet', 'mainnet-beta')),
          recipient TEXT NOT NULL,
          mint TEXT NOT NULL,
          amount_micros INTEGER NOT NULL CHECK (amount_micros BETWEEN 1 AND ${MAX_MICROS}),
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL CHECK (expires_at > created_at),
          signature TEXT,
          paid_at TEXT,
          UNIQUE (network, signature),
          CHECK ((signature IS NULL) = (paid_at IS NULL))
        ) STRICT;

        CREATE INDEX IF NOT EXISTS gateway_topups_key_date
          ON gateway_topups(key_id, created_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS gateway_topups_active
          ON gateway_topups(key_id, expires_at) WHERE signature IS NULL;
      `);
      initializeCustomerControls(this.db);
      this.#writeTransaction(() => addMissingColumns(this.db, 'gateway_paid_runs', { guard_principal: 'TEXT' }));
      initializePolicies(this.db);
      initializeAttestations(this.db);
      initializeHistory(this.db);
      initializeWatches(this.db);
      initializeWorkspaceControls(this.db);
      initializeWebhooks(this.db);
      initializeAgentControls(this.db);
      initializeOAuth(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  createKey({ name, monthlyLimit } = {}) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
      throw new AppError('Key name must contain between 1 and 100 characters.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    if (!Number.isSafeInteger(monthlyLimit) || monthlyLimit < 1) {
      throw new AppError('Monthly limit must be a positive integer.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const id = randomUUID();
    const token = `cnk_${randomBytes(32).toString('base64url')}`;
    const keyName = name.trim();
    this.db.prepare(`
      INSERT INTO gateway_keys (id, name, token_hash, monthly_limit) VALUES (?, ?, ?, ?)
    `).run(id, keyName, keyHash(token), monthlyLimit);
    return { id, name: keyName, monthlyLimit, token };
  }

  authenticate(header) {
    const { id, name, monthlyLimit } = this.authenticateCredential(header);
    return { id, name, monthlyLimit };
  }

  authenticateCredential(header) {
    const sessionProof = this.#sessionAuthorizations.get(header);
    if (sessionProof) {
      const session = this.#customerSessionByHash(sessionProof.hash, sessionProof.privyAppId);
      if (!session) throw invalidSession();
      const { id, name, monthlyLimit, email } = session;
      return { id, name, monthlyLimit, ...(email && { accountId: id }) };
    }
    const match = typeof header === 'string' && /^Bearer +(cnk_[a-z0-9_-]{43})$/i.exec(header);
    if (!match) throw invalidKey();
    const hash = keyHash(match[1]);
    const now = this.now();
    const nowIso = now.toISOString();
    const integration = this.db.prepare(`
      SELECT ledger.id, ledger.name, ledger.monthly_limit AS monthlyLimit,
        integration.id AS integrationKeyId, integration.last_used_at AS lastUsedAt, integration.label,
        integration.kind, integration.mode, integration.scopes_json AS scopesJson, integration.paused_at AS pausedAt,
        integration.daily_action_limit_micros AS dailyActionLimitMicros, integration.approval_above_micros AS approvalAboveMicros
      FROM gateway_integration_keys AS integration JOIN gateway_keys AS ledger ON ledger.id = integration.key_id
      WHERE integration.token_hash = ? AND integration.revoked_at IS NULL AND ledger.revoked_at IS NULL
        AND (integration.expires_at IS NULL OR integration.expires_at > ?)
    `).get(hash, nowIso);
    if (integration) {
      const { lastUsedAt, scopesJson, pausedAt, ...credential } = integration;
      if (!this.supportsKeyMode(credential.mode)) throw invalidKey();
      if (pausedAt) {
        throw new AppError('This API key is paused. Resume it from the dashboard.', { code: 'KEY_PAUSED', status: 403, details: { pausedAt } });
      }
      assertWorkspaceActive(this, credential.id);
      credential.scopes = scopesJson ? JSON.parse(scopesJson) : null;
      const updateBefore = new Date(now.getTime() - 60_000).toISOString();
      if (!lastUsedAt || lastUsedAt <= updateBefore) {
        this.db.prepare(`
          UPDATE gateway_integration_keys SET last_used_at = ?
          WHERE id = ? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at <= ?)
        `).run(nowIso, credential.integrationKeyId, updateBefore);
      }
      return { ...credential, accountId: credential.id };
    }
    const key = this.db.prepare(`
      SELECT keys.id, keys.name, keys.monthly_limit AS monthlyLimit FROM gateway_keys AS keys
      WHERE keys.token_hash = ? AND keys.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM gateway_accounts WHERE key_id = keys.id)
    `).get(hash);
    if (!key) throw invalidKey();
    return { ...key, kind: 'secret', mode: 'live', scopes: null };
  }

  // Authenticates and checks that the credential holds scope. Dashboard sessions and keys created before
  // scopes existed hold every scope.
  authorize(header, scope) {
    return requireScope(this.authenticateCredential(header), scope);
  }

  createCustomerSession(authorization, replacesToken) {
    if (typeof authorization !== 'string') throw invalidKey();
    return this.#writeTransaction(() => {
      const key = this.authenticateCredential(authorization);
      if (key.accountId) throw invalidKey();
      return this.#issueCustomerSession(key, replacesToken);
    });
  }

  #issueCustomerSession(key, replacesToken, privyAppId) {
    const now = this.now();
    const expiresAt = new Date(now.getTime() + CUSTOMER_SESSION_MAX_AGE * 1000).toISOString();
    const token = `cns_${randomBytes(32).toString('base64url')}`;
    this.db.prepare('DELETE FROM gateway_customer_sessions WHERE expires_at <= ?').run(now.toISOString());
    this.revokeCustomerSession(replacesToken);
    if (key.email) {
      this.db.prepare(`
        DELETE FROM gateway_customer_sessions WHERE token_hash IN (
          SELECT token_hash FROM gateway_customer_sessions WHERE key_id = ?
          ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )
      `).run(key.id, MAX_CUSTOMER_SESSIONS - 1);
    }
    this.db.prepare(`
      INSERT INTO gateway_customer_sessions (token_hash, key_id, expires_at) VALUES (?, ?, ?)
    `).run(keyHash(token), key.id, expiresAt);
    if (privyAppId) {
      this.db.prepare('INSERT INTO gateway_privy_sessions (token_hash, app_id) VALUES (?, ?)').run(keyHash(token), privyAppId);
    }
    const { email, ...account } = key;
    return { token, session: { ...account, ...publicAccountEmail(email), expiresAt, ...(privyAppId && { authProvider: 'privy' }) } };
  }

  #customerSessionByHash(hash, privyAppId) {
    const row = this.db.prepare(`
      SELECT keys.id, keys.name, keys.monthly_limit AS monthlyLimit, session.expires_at AS expiresAt, account.email,
        privy.app_id AS privyAppId
      FROM gateway_customer_sessions AS session JOIN gateway_keys AS keys ON keys.id = session.key_id
      LEFT JOIN gateway_accounts AS account ON account.key_id = keys.id
      LEFT JOIN gateway_privy_sessions AS privy ON privy.token_hash = session.token_hash
      WHERE session.token_hash = ? AND session.expires_at > ? AND keys.revoked_at IS NULL
    `).get(hash, this.now().toISOString());
    if (!row || (privyAppId !== undefined && row.privyAppId !== privyAppId)) return null;
    const { email, privyAppId: boundAppId, ...session } = row;
    return { ...session, ...publicAccountEmail(email), ...(boundAppId && { authProvider: 'privy' }) };
  }

  getCustomerSession(token, privyAppId) {
    if (typeof token !== 'string' || !CUSTOMER_SESSION_PATTERN.test(token)) return null;
    return this.#customerSessionByHash(keyHash(token), privyAppId);
  }

  authorizeCustomerSession(token, privyAppId) {
    if (typeof token !== 'string' || !CUSTOMER_SESSION_PATTERN.test(token)) return undefined;
    const hash = keyHash(token);
    if (!this.#customerSessionByHash(hash, privyAppId)) return undefined;
    const proof = Object.freeze({});
    this.#sessionAuthorizations.set(proof, { hash, privyAppId });
    return proof;
  }

  revokeCustomerSession(token) {
    if (typeof token !== 'string' || !CUSTOMER_SESSION_PATTERN.test(token)) return false;
    return this.db.prepare('DELETE FROM gateway_customer_sessions WHERE token_hash = ?').run(keyHash(token)).changes === 1;
  }

  createRegisteredAccount({ name, email, passwordHash, monthlyLimit }, replacesToken) {
    return this.#writeTransaction(() => {
      // The ledger ID stays fixed even after customers rotate every integration key.
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO gateway_keys (id, name, token_hash, monthly_limit) VALUES (?, ?, ?, ?)
      `).run(id, name, keyHash(randomBytes(32)), monthlyLimit);
      const result = this.db.prepare(`
        INSERT INTO gateway_accounts (key_id, email, password_hash, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (email) DO NOTHING
      `).run(id, email, passwordHash, this.now().toISOString());
      if (!result.changes) {
        throw new AppError('An account already exists for this email.', { code: 'ACCOUNT_ALREADY_EXISTS', status: 409 });
      }
      return this.#issueCustomerSession({ id, name, monthlyLimit, email }, replacesToken);
    });
  }

  getAccountCredential(email) {
    return this.db.prepare(`
      SELECT account.key_id AS id, account.password_hash AS passwordHash
      FROM gateway_accounts AS account JOIN gateway_keys AS keys ON keys.id = account.key_id
      WHERE account.email = ? AND keys.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM gateway_privy_identities WHERE key_id = account.key_id)
    `).get(email);
  }

  createRegisteredSession(keyId, replacesToken) {
    return this.#writeTransaction(() => {
      const account = this.db.prepare(`
        SELECT keys.id, keys.name, keys.monthly_limit AS monthlyLimit, account.email
        FROM gateway_accounts AS account JOIN gateway_keys AS keys ON keys.id = account.key_id
        WHERE account.key_id = ? AND keys.revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM gateway_privy_identities WHERE key_id = account.key_id)
      `).get(keyId);
      if (!account) throw invalidSession();
      return this.#issueCustomerSession(account, replacesToken);
    });
  }

  createPrivySession({ appId, subject, email, monthlyLimit, migrationKeyId, signupCreditMicros = 0 }, replacesToken) {
    checkMicros(signupCreditMicros, 'signupCreditMicros', 0);
    return this.#writeTransaction(() => {
      const linked = this.db.prepare(`
        SELECT keys.id, keys.name, keys.monthly_limit AS monthlyLimit, accounts.email, keys.revoked_at AS revokedAt
        FROM gateway_privy_identities AS privy JOIN gateway_keys AS keys ON keys.id = privy.key_id
        JOIN gateway_accounts AS accounts ON accounts.key_id = keys.id
        WHERE privy.app_id = ? AND privy.subject = ?
      `).get(appId, subject);
      if (linked) {
        const { revokedAt, ...account } = linked;
        if (revokedAt) throw invalidSession();
        return this.#issueCustomerSession(account, replacesToken, appId);
      }

      const accountEmail = email ?? PRIVY_ACCOUNT_KEY_PREFIX + keyHash(JSON.stringify([appId, subject]));
      const existing = this.db.prepare(`
        SELECT keys.id, keys.name, keys.monthly_limit AS monthlyLimit, accounts.email, keys.revoked_at AS revokedAt,
          EXISTS (SELECT 1 FROM gateway_privy_identities WHERE key_id = keys.id) AS hasPrivy
        FROM gateway_accounts AS accounts JOIN gateway_keys AS keys ON keys.id = accounts.key_id
        WHERE accounts.email = ?
      `).get(accountEmail);
      let account;
      if (existing) {
        if (existing.revokedAt || existing.hasPrivy) {
          throw new AppError('This email is already associated with another account identity.', { code: 'PRIVY_ACCOUNT_CONFLICT', status: 409 });
        }
        if (migrationKeyId !== existing.id) {
          throw new AppError('Enter your previous TracePier password to keep your existing workspace.', { code: 'PRIVY_LINK_REQUIRED', status: 409 });
        }
        const { revokedAt, hasPrivy, ...previous } = existing;
        account = previous;
        this.db.prepare("UPDATE gateway_accounts SET password_hash = 'privy-only' WHERE key_id = ?").run(account.id);
        this.db.prepare('DELETE FROM gateway_customer_sessions WHERE key_id = ?').run(account.id);
      } else {
        account = { id: randomUUID(), name: 'Personal workspace', monthlyLimit, email: accountEmail };
        this.db.prepare('INSERT INTO gateway_keys (id, name, token_hash, monthly_limit) VALUES (?, ?, ?, ?)')
          .run(account.id, account.name, keyHash(randomBytes(32)), monthlyLimit);
        this.db.prepare(`
          INSERT INTO gateway_accounts (key_id, email, password_hash, created_at) VALUES (?, ?, 'privy-only', ?)
        `).run(account.id, accountEmail, this.now().toISOString());
        if (signupCreditMicros) this.#applyCredit(account.id, signupCreditMicros, `signup-credit:${account.id}`);
      }
      this.db.prepare('INSERT INTO gateway_privy_identities (app_id, subject, key_id) VALUES (?, ?, ?)')
        .run(appId, subject, account.id);
      return this.#issueCustomerSession(account, replacesToken, appId);
    });
  }

  consumeAuthAttempts(buckets) {
    const now = this.now().getTime();
    const clean = now - this.#lastAuthAttemptCleanup >= AUTH_ATTEMPT_CLEANUP_MS;
    const accepted = this.#writeTransaction(() => {
      if (clean) this.db.prepare('DELETE FROM gateway_auth_attempts WHERE expires_at <= ?').run(now);
      const consume = this.db.prepare(`
        INSERT INTO gateway_auth_attempts (bucket_key, attempt_count, expires_at) VALUES (?, 1, ?)
        ON CONFLICT (bucket_key) DO UPDATE SET
          attempt_count = CASE WHEN expires_at <= ? THEN 1 ELSE attempt_count + 1 END,
          expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
        WHERE expires_at <= ? OR attempt_count < ?
      `);
      for (const { subject, limit } of buckets) {
        const result = consume.run(keyHash(subject), now + AUTH_ATTEMPT_WINDOW_MS, now, now, now, limit);
        if (!result.changes) return false;
      }
      return true;
    });
    if (clean) this.#lastAuthAttemptCleanup = now;
    return accepted;
  }

  isRegisteredAccount(keyId) {
    return Boolean(this.db.prepare('SELECT 1 FROM gateway_accounts WHERE key_id = ?').get(keyId));
  }

  requireIntegrationKey(keyId) {
    if (this.isRegisteredAccount(keyId) && !this.#activeIntegrationKeyCount(keyId)) {
      throw new AppError('Create an API key to continue.', { code: 'INTEGRATION_KEY_REQUIRED', status: 409 });
    }
  }

  #activeIntegrationKeyCount(keyId) {
    return this.db.prepare(`
      SELECT count(*) AS total FROM gateway_integration_keys
      WHERE key_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
        AND (mode = 'live' OR ?)
    `).get(keyId, this.now().toISOString(), Number(this.#allowTestKeys)).total;
  }

  listIntegrationKeys(keyId) {
    if (!this.isRegisteredAccount(keyId)) throw invalidSession();
    return this.db.prepare(`
      SELECT ${INTEGRATION_KEY_COLUMNS} FROM gateway_integration_keys WHERE key_id = ? AND (mode = 'live' OR ?)
      ORDER BY (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)) DESC, created_at DESC, rowid DESC LIMIT ?
    `).all(keyId, Number(this.#allowTestKeys), this.now().toISOString(), MAX_RETAINED_INTEGRATION_KEYS).map(integrationKeyRecord);
  }

  getIntegrationKey(keyId, id) {
    return integrationKeyRecord(this.db.prepare(`
      SELECT ${INTEGRATION_KEY_COLUMNS} FROM gateway_integration_keys WHERE key_id = ? AND id = ? AND (mode = 'live' OR ?)
    `).get(keyId, id, Number(this.#allowTestKeys)));
  }

  getScheduledCredential(keyId, integrationKeyId) {
    const key = this.getIntegrationKey(keyId, integrationKeyId);
    if (!key || key.mode !== 'live' || key.revokedAt || key.pausedAt || (key.expiresAt && key.expiresAt <= this.now().toISOString())) return null;
    const workspace = this.db.prepare('SELECT id, name, monthly_limit AS monthlyLimit FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(keyId);
    if (!workspace) return null;
    const { kind, mode, scopes, label, dailyActionLimitMicros, approvalAboveMicros } = key;
    return { ...workspace, accountId: keyId, integrationKeyId, kind, mode, scopes, label, dailyActionLimitMicros, approvalAboveMicros };
  }

  // Pause or resume one key, or change an agent key's limits. Fields left out keep their value.
  updateIntegrationKey(keyId, id, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new AppError('Send the change as a JSON object.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const unknown = Object.keys(input).find((field) => !['paused', 'pauseReason', 'dailyActionLimitMicros', 'approvalAboveMicros'].includes(field));
    if (unknown) throw new AppError(`Unsupported field: ${unknown}.`, { code: 'INVALID_ARGUMENT', status: 400 });
    if (input.paused !== undefined && typeof input.paused !== 'boolean') {
      throw new AppError('paused must be true or false.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    if (input.pauseReason !== undefined && input.pauseReason !== null && (typeof input.pauseReason !== 'string' || input.pauseReason.length > 300)) {
      throw new AppError('pauseReason must be text of at most 300 characters.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const daily = Object.hasOwn(input, 'dailyActionLimitMicros') ? checkOptionalMicros(input.dailyActionLimitMicros, 'dailyActionLimitMicros') : undefined;
    const approval = Object.hasOwn(input, 'approvalAboveMicros') ? checkOptionalMicros(input.approvalAboveMicros, 'approvalAboveMicros') : undefined;
    return this.#writeTransaction(() => {
      const key = this.getIntegrationKey(keyId, id);
      if (!key || key.revokedAt) throw new AppError('API key not found.', { code: 'INTEGRATION_KEY_NOT_FOUND', status: 404 });
      if ((daily !== undefined || approval !== undefined) && key.kind !== 'agent') {
        throw new AppError('Only agent keys have action limits.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const now = this.now().toISOString();
      if (input.paused === true && !key.pausedAt) {
        this.db.prepare('UPDATE gateway_integration_keys SET paused_at = ?, pause_reason = ? WHERE id = ?').run(now, input.pauseReason?.trim() || null, id);
      } else if (input.paused === false && key.pausedAt) {
        this.db.prepare('UPDATE gateway_integration_keys SET paused_at = NULL, pause_reason = NULL WHERE id = ?').run(id);
      }
      if (daily !== undefined) this.db.prepare('UPDATE gateway_integration_keys SET daily_action_limit_micros = ? WHERE id = ?').run(daily, id);
      if (approval !== undefined) this.db.prepare('UPDATE gateway_integration_keys SET approval_above_micros = ? WHERE id = ?').run(approval, id);
      return this.getIntegrationKey(keyId, id);
    });
  }

  supportsKeyMode(mode) {
    return mode === 'live' || (mode === 'test' && this.#allowTestKeys);
  }

  // Checks a key's type, mode, scopes, and agent limits without creating anything.
  validateIntegrationKeySettings({ kind = 'secret', mode = 'live', scopes, dailyActionLimitMicros, approvalAboveMicros } = {}) {
    if (mode === 'test' && !this.supportsKeyMode(mode)) {
      throw new AppError('Create a live TracePier API key for this connection.', { code: 'TEST_KEYS_DISABLED', status: 400 });
    }
    const grantedScopes = normalizeScopes(scopes, { kind, mode });
    const dailyLimit = checkOptionalMicros(dailyActionLimitMicros, 'dailyActionLimitMicros');
    const approvalAbove = checkOptionalMicros(approvalAboveMicros, 'approvalAboveMicros');
    if ((dailyLimit !== null || approvalAbove !== null) && kind !== 'agent') {
      throw new AppError('Only agent keys have action limits.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return { grantedScopes, dailyLimit, approvalAbove };
  }

  createIntegrationKey(keyId, { label = 'Integration key', expiresInDays, kind = 'secret', mode = 'live', scopes, dailyActionLimitMicros, approvalAboveMicros, oauthClientId = null } = {}) {
    checkText(label, 'Key label', 100);
    if (expiresInDays != null && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365)) {
      throw new AppError('Key expiry must be between 1 and 365 days.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const { grantedScopes, dailyLimit, approvalAbove } = this.validateIntegrationKeySettings({ kind, mode, scopes, dailyActionLimitMicros, approvalAboveMicros });
    return this.#writeTransaction(() => {
      if (!this.db.prepare(`
        SELECT 1 FROM gateway_accounts AS account JOIN gateway_keys AS keys ON keys.id = account.key_id
        WHERE account.key_id = ? AND keys.revoked_at IS NULL
      `).get(keyId)) throw invalidSession();
      if (this.#activeIntegrationKeyCount(keyId) >= MAX_ACTIVE_INTEGRATION_KEYS) {
        throw new AppError('Revoke a key before creating another. An account can have up to 20 active keys.', {
          code: 'INTEGRATION_KEY_LIMIT', status: 409,
        });
      }
      const now = this.now();
      const record = {
        id: randomUUID(), label: label.trim(), createdAt: now.toISOString(),
        expiresAt: expiresInDays == null ? null : new Date(now.getTime() + expiresInDays * DAY_MS).toISOString(),
        revokedAt: null, lastUsedAt: null,
      };
      const token = `cnk_${randomBytes(32).toString('base64url')}`;
      const maskedKey = `cnk_••••••••${token.slice(-4)}`;
      this.db.prepare(`
        INSERT INTO gateway_integration_keys (id, key_id, label, token_hash, masked_key, created_at, expires_at,
          kind, mode, scopes_json, daily_action_limit_micros, approval_above_micros, oauth_client_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(record.id, keyId, record.label, keyHash(token), maskedKey, record.createdAt, record.expiresAt,
        kind, mode, JSON.stringify(grantedScopes), dailyLimit, approvalAbove, oauthClientId);
      this.db.prepare(`
        DELETE FROM gateway_integration_keys WHERE id IN (
          SELECT id FROM gateway_integration_keys WHERE key_id = ? AND (mode = 'live' OR ?)
          ORDER BY (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)) DESC, created_at DESC, rowid DESC
          LIMIT -1 OFFSET ?
        )
      `).run(keyId, Number(this.#allowTestKeys), record.createdAt, MAX_RETAINED_INTEGRATION_KEYS);
      return { ...this.getIntegrationKey(keyId, record.id), token };
    });
  }

  revokeIntegrationKey(keyId, id) {
    if (!this.isRegisteredAccount(keyId)) throw invalidSession();
    const result = this.db.prepare(`
      UPDATE gateway_integration_keys SET revoked_at = ? WHERE key_id = ? AND id = ? AND revoked_at IS NULL
    `).run(this.now().toISOString(), keyId, id);
    return result.changes === 1;
  }

  revokeKey(id) {
    return this.db.prepare(`
      UPDATE gateway_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL
    `).run(this.now().toISOString(), id).changes === 1;
  }

  reserveCall({ keyId, provider, operation, runId }) {
    const now = this.now();
    const window = currentWindow(now);
    // Keep the quota check and reservation in one SQLite write statement across all workers.
    let reservation;
    try {
      reservation = this.db.prepare(`
        INSERT INTO gateway_calls (key_id, provider, operation, run_id, attempted_at, window_start, status)
        SELECT id, ?, ?, ?, ?, ?, 'pending'
        FROM gateway_keys
        WHERE id = ? AND revoked_at IS NULL
          AND (SELECT COUNT(*) FROM gateway_calls WHERE key_id = ? AND window_start = ?) < monthly_limit
          AND NOT EXISTS (
            SELECT 1 FROM gateway_paid_runs AS run
            JOIN gateway_quotes AS quote ON quote.id = run.quote_id
            WHERE run.id = ? AND (run.key_id <> ? OR run.status <> 'running' OR
              (SELECT COUNT(*) FROM gateway_calls WHERE key_id = ? AND run_id = ?) >= quote.max_provider_calls)
          )
      `).run(provider, operation, runId, now.toISOString(), window.start, keyId, keyId, window.start,
        runId, keyId, keyId, runId);
    } catch (error) {
      if ([5, 6].includes(error?.errcode & 0xff)) {
        throw new AppError('Gateway usage is temporarily busy.', { code: 'GATEWAY_USAGE_BUSY', status: 503 });
      }
      throw error;
    }
    if (reservation.changes === 1) return reservation.lastInsertRowid;

    const key = this.db.prepare('SELECT revoked_at FROM gateway_keys WHERE id = ?').get(keyId);
    if (!key || key.revoked_at !== null) {
      throw new AppError('This TracePier key is no longer active.', { code: 'GATEWAY_KEY_REVOKED', status: 429 });
    }
    const run = this.db.prepare(`
      SELECT run.key_id AS keyId, run.status, quote.max_provider_calls AS maxProviderCalls,
        (SELECT COUNT(*) FROM gateway_calls WHERE key_id = run.key_id AND run_id = run.id) AS attempted
      FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
      WHERE run.id = ?
    `).get(runId);
    if (run && (run.keyId !== keyId || run.status !== 'running')) {
      throw new AppError('This paid run is no longer active.', { code: 'RUN_NOT_ACTIVE', status: 409 });
    }
    if (run && run.attempted >= run.maxProviderCalls) {
      throw new AppError('This run reached the quoted provider-call limit.', { code: 'RUN_CALL_LIMIT_EXCEEDED', status: 429 });
    }
    throw new AppError('Monthly TracePier provider-call limit reached.', {
      code: 'GATEWAY_QUOTA_EXCEEDED', status: 429, details: { resetsAt: window.end },
    });
  }

  finishCall(id, { status }) {
    if (status !== 'success' && status !== 'failed') throw new TypeError('Invalid provider call status.');
    return this.db.prepare(`
      UPDATE gateway_calls SET status = ? WHERE id = ? AND status = 'pending'
    `).run(status, id).changes === 1;
  }

  usage(keyId) {
    const key = this.db.prepare('SELECT monthly_limit AS limitValue FROM gateway_keys WHERE id = ?').get(keyId);
    if (!key) throw invalidKey();

    const window = currentWindow(this.now());
    const rows = this.db.prepare(`
      SELECT provider, COUNT(*) AS used,
        SUM(status = 'success') AS success, SUM(status = 'failed') AS failed, SUM(status = 'pending') AS pending
      FROM gateway_calls WHERE key_id = ? AND window_start = ? GROUP BY provider ORDER BY provider
    `).all(keyId, window.start);
    const byProvider = Object.fromEntries(rows.map(({ provider, ...counts }) => [provider, counts]));
    return { window, used: rows.reduce((total, row) => total + row.used, 0), limit: key.limitValue, byProvider };
  }

  rankingUsage({ from, to, previousFrom }) {
    return this.db.prepare(`
      SELECT coalesce(quote.tool_id, calls.operation) AS toolId,
        count(DISTINCT CASE WHEN calls.attempted_at >= ? THEN calls.run_id END) AS runs,
        count(DISTINCT CASE WHEN calls.attempted_at < ? THEN calls.run_id END) AS previousRuns,
        sum(calls.attempted_at >= ?) AS calls,
        sum(calls.attempted_at < ?) AS previousCalls
      FROM gateway_calls AS calls
      LEFT JOIN gateway_paid_runs AS run ON run.id = calls.run_id
      LEFT JOIN gateway_quotes AS quote ON quote.id = run.quote_id
      WHERE calls.status = 'success' AND calls.attempted_at >= ? AND calls.attempted_at < ?
      GROUP BY toolId
    `).all(from, from, from, from, previousFrom, to).map((row) => ({ ...row }));
  }

  dashboardActivity(keyId, days) {
    const now = this.now();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const firstDay = today - (days - 1) * DAY_MS;
    const from = new Date(firstDay).toISOString();
    const to = now.toISOString();
    const calls = this.db.prepare(`
      SELECT substr(attempted_at, 1, 10) AS date, count(*) AS attemptedProviderCalls,
        sum(status = 'success') AS successfulProviderCalls, sum(status = 'failed') AS failedProviderCalls,
        sum(status = 'pending') AS pendingProviderCalls
      FROM gateway_calls WHERE key_id = ? AND attempted_at >= ? AND attempted_at <= ? GROUP BY date
    `).all(keyId, from, to);
    const settlements = this.db.prepare(`
      SELECT substr(finished_at, 1, 10) AS date, count(*) AS runs, sum(charged_micros) AS chargedMicros
      FROM gateway_paid_runs WHERE key_id = ? AND finished_at >= ? AND finished_at <= ? GROUP BY date
    `).all(keyId, from, to);
    const callsByDay = new Map(calls.map((row) => [row.date, row]));
    const settlementsByDay = new Map(settlements.map((row) => [row.date, row]));
    const daily = Array.from({ length: days }, (_, index) => {
      const date = new Date(firstDay + index * DAY_MS).toISOString().slice(0, 10);
      return { ...ACTIVITY_ZERO, ...callsByDay.get(date), ...settlementsByDay.get(date), date };
    });
    const totals = Object.fromEntries(Object.keys(ACTIVITY_ZERO)
      .map((name) => [name, daily.reduce((total, day) => total + day[name], 0)]));
    const recentRuns = this.db.prepare(`
      SELECT run.id, quote.tool_id AS toolId, run.status, run.started_at AS startedAt,
        run.finished_at AS finishedAt, run.charged_micros AS chargedMicros,
        (SELECT count(*) FROM gateway_calls WHERE key_id = run.key_id AND run_id = run.id) AS attemptedProviderCalls
      FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
      WHERE run.key_id = ? AND run.started_at >= ? AND run.started_at <= ?
      ORDER BY run.started_at DESC, run.id DESC LIMIT 20
    `).all(keyId, from, to).map((row) => ({ ...row }));
    return { window: { days, from, to, timeZone: 'UTC' }, daily, totals, recentRuns };
  }

  // Runs work in one immediate write transaction. Used by modules that keep their own tables.
  transaction(work) {
    return this.#writeTransaction(work);
  }

  #writeTransaction(work) {
    let started = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      started = true;
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (started) this.db.exec('ROLLBACK');
      if ([5, 6].includes(error?.errcode & 0xff)) {
        throw new AppError('Gateway usage is temporarily busy.', { code: 'GATEWAY_USAGE_BUSY', status: 503 });
      }
      throw error;
    }
  }

  #ensureBalance(keyId) {
    this.db.prepare(`
      INSERT INTO gateway_balances (key_id) VALUES (?) ON CONFLICT (key_id) DO NOTHING
    `).run(keyId);
  }

  getBalance(keyId) {
    const balance = this.db.prepare(`
      SELECT COALESCE(available_micros, 0) AS availableMicros,
        COALESCE(reserved_micros, 0) AS reservedMicros
      FROM gateway_keys LEFT JOIN gateway_balances ON key_id = gateway_keys.id
      WHERE gateway_keys.id = ?
    `).get(keyId);
    if (!balance) throw invalidKey();
    return { currency: 'USD', ...balance };
  }

  getSignupCredit(keyId) {
    const event = this.db.prepare(`
      SELECT available_delta_micros AS amountMicros, created_at AS createdAt
      FROM gateway_balance_events WHERE key_id = ? AND reference = ? AND kind = 'credit'
    `).get(keyId, `signup-credit:${keyId}`);
    return event ? { ...event } : null;
  }

  creditBalance(keyId, { amountMicros, reference }) {
    checkMicros(amountMicros, 'amountMicros', 1);
    checkText(reference, 'reference', 255);
    return this.#writeTransaction(() => this.#applyCredit(keyId, amountMicros, reference));
  }

  #applyCredit(keyId, amountMicros, reference) {
    const credit = this.db.prepare(`
        SELECT key_id AS keyId, available_delta_micros AS amountMicros
        FROM gateway_balance_events WHERE reference = ?
      `).get(reference);
    if (credit) {
      if (credit.keyId !== keyId || credit.amountMicros !== amountMicros) {
        throw new AppError('This credit reference has already been applied.', { code: 'CREDIT_REFERENCE_CONFLICT', status: 409 });
      }
      return { applied: false, balance: this.getBalance(keyId) };
    }
    const before = this.getBalance(keyId);
    if (amountMicros > MAX_MICROS - before.reservedMicros - before.availableMicros) {
      throw new AppError('The credited balance would exceed the supported USD amount.', { code: 'BALANCE_LIMIT_EXCEEDED', status: 409 });
    }
    this.#ensureBalance(keyId);
    this.db.prepare('UPDATE gateway_balances SET available_micros = available_micros + ? WHERE key_id = ?').run(amountMicros, keyId);
    this.db.prepare(`
        INSERT INTO gateway_balance_events (key_id, reference, kind, available_delta_micros, reserved_delta_micros, created_at)
        VALUES (?, ?, 'credit', ?, 0, ?)
      `).run(keyId, reference, amountMicros, this.now().toISOString());
    return { applied: true, balance: this.getBalance(keyId) };
  }

  bindFundingNetwork(network) {
    this.#writeTransaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO gateway_funding_network (singleton, network) VALUES (1, ?)').run(network);
      const bound = this.db.prepare('SELECT network FROM gateway_funding_network WHERE singleton = 1').get();
      if (bound?.network !== network) throw new Error('Use a separate gateway database for each Solana funding network.');
    });
  }

  createTopup({ keyId, network, recipient, mint, amountMicros, expiresAt }) {
    checkMicros(amountMicros, 'amountMicros', 1);
    return this.#writeTransaction(() => {
      if (!this.db.prepare('SELECT 1 FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(keyId)) throw invalidKey();
      this.requireIntegrationKey(keyId);
      const now = this.now().toISOString();
      const { count } = this.db.prepare(`
        SELECT COUNT(*) AS count FROM gateway_topups WHERE key_id = ? AND signature IS NULL AND expires_at > ?
      `).get(keyId, now);
      if (count >= 5) throw new AppError('There are already five active top-ups for this key.', { code: 'TOPUP_LIMIT_REACHED', status: 429 });
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO gateway_topups (id, key_id, network, recipient, mint, amount_micros, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, keyId, network, recipient, mint, amountMicros, now, expiresAt);
      return this.getTopup(keyId, id);
    });
  }

  getTopup(keyId, id) {
    return this.db.prepare(`SELECT ${TOPUP_COLUMNS} FROM gateway_topups WHERE key_id = ? AND id = ?`).get(keyId, id) ?? null;
  }

  listTopups(keyId) {
    return this.db.prepare(`SELECT ${TOPUP_COLUMNS} FROM gateway_topups WHERE key_id = ? ORDER BY created_at DESC, id DESC LIMIT 20`).all(keyId);
  }

  confirmTopup(keyId, id, signature) {
    return this.#writeTransaction(() => {
      if (!this.db.prepare('SELECT 1 FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(keyId)) throw invalidKey();
      const topup = this.getTopup(keyId, id);
      if (!topup) throw new AppError('Top-up not found.', { code: 'TOPUP_NOT_FOUND', status: 404 });
      if (topup.signature === signature) return { topup, applied: false, balance: this.getBalance(keyId) };
      if (topup.signature || this.db.prepare('SELECT 1 FROM gateway_topups WHERE network = ? AND signature = ?').get(topup.network, signature)) {
        throw new AppError('This top-up or transaction has already been used.', { code: 'TOPUP_ALREADY_USED', status: 409 });
      }
      const { applied, balance } = this.#applyCredit(keyId, topup.amountMicros, `solana-topup:${topup.network}:${signature}`);
      this.db.prepare('UPDATE gateway_topups SET signature = ?, paid_at = ? WHERE id = ?').run(signature, this.now().toISOString(), id);
      return { topup: this.getTopup(keyId, id), applied, balance };
    });
  }

  #checkCustomerQuoteCapacity(keyId, maxCostMicros, now, { sandbox = false } = {}) {
    // A $0 quote (V1 free runs) needs no balance; the workspace's provider-call quota still applies.
    if (!sandbox && maxCostMicros > 0 && this.getBalance(keyId).availableMicros < maxCostMicros) {
      throw new AppError('Add credits to cover this tool call.', { code: 'INSUFFICIENT_BALANCE', status: 402 });
    }
    const expired = `SELECT quote_id FROM gateway_pending_customer_quotes WHERE key_id = ? AND expires_at <= ?`;
    this.db.prepare(`DELETE FROM gateway_quote_plans WHERE quote_id IN (${expired})`).run(keyId, now);
    this.db.prepare(`DELETE FROM gateway_quotes WHERE id IN (${expired})`).run(keyId, now);
    const { total } = this.db.prepare(`
      SELECT count(*) AS total FROM gateway_pending_customer_quotes WHERE key_id = ?
    `).get(keyId);
    if (total >= MAX_PENDING_CUSTOMER_QUOTES) {
      throw new AppError('Run an existing quote or wait for it to expire before requesting more.', {
        code: 'CUSTOMER_QUOTE_LIMIT', status: 429,
      });
    }
  }

  createQuote({ id, keyId, toolId, inputHash, maxProviderCalls, maxCostMicros, priceMicros, pricingVersion, expiresAt, plan, authorization }) {
    checkText(id, 'id');
    checkText(toolId, 'toolId');
    checkText(inputHash, 'inputHash');
    checkText(pricingVersion, 'pricingVersion');
    checkMicros(maxCostMicros, 'maxCostMicros');
    checkMicros(priceMicros, 'priceMicros');
    if (!Number.isInteger(maxProviderCalls) || maxProviderCalls < 0 || maxProviderCalls > 50 || priceMicros > maxCostMicros) {
      throw new AppError('The quote has an invalid price or provider-call limit.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const now = this.now();
    const expiry = new Date(expiresAt);
    if (!Number.isFinite(expiry.getTime()) || expiry <= now) {
      throw new AppError('The quote expiry must be in the future.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return this.#writeTransaction(() => {
      if (authorization !== undefined && this.authenticate(authorization).id !== keyId) throw invalidKey();
      this.requireIntegrationKey(keyId);
      const registered = this.isRegisteredAccount(keyId);
      if (registered) this.#checkCustomerQuoteCapacity(keyId, maxCostMicros, now.toISOString(), { sandbox: pricingVersion === SANDBOX_PRICING_VERSION });
      const inserted = this.db.prepare(`
        INSERT INTO gateway_quotes (id, key_id, tool_id, input_hash, max_provider_calls, max_cost_micros,
          price_micros, pricing_version, expires_at, created_at)
        SELECT ?, id, ?, ?, ?, ?, ?, ?, ?, ? FROM gateway_keys WHERE id = ? AND revoked_at IS NULL
        ON CONFLICT (id) DO NOTHING
      `).run(id, toolId, inputHash, maxProviderCalls, maxCostMicros, priceMicros, pricingVersion,
        expiry.toISOString(), now.toISOString(), keyId);
      if (inserted.changes === 0) {
        if (!this.db.prepare('SELECT 1 FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(keyId)) throw invalidKey();
        throw new AppError('The quote ID has already been issued.', { code: 'QUOTE_ID_CONFLICT', status: 409 });
      }
      if (plan) this.db.prepare('INSERT INTO gateway_quote_plans (quote_id, plan_json) VALUES (?, ?)').run(id, JSON.stringify(plan));
      if (registered) this.db.prepare(`
        INSERT INTO gateway_pending_customer_quotes (quote_id, key_id, expires_at) VALUES (?, ?, ?)
      `).run(id, keyId, expiry.toISOString());
      return this.getQuote(keyId, id);
    });
  }

  getQuote(keyId, id) {
    const record = this.db.prepare(`
      SELECT ${QUOTE_COLUMNS}, (SELECT plan_json FROM gateway_quote_plans WHERE quote_id = gateway_quotes.id) AS planJson
      FROM gateway_quotes WHERE key_id = ? AND id = ?
    `).get(keyId, id);
    if (!record) return null;
    const { planJson, ...quote } = record;
    return { ...quote, ...(planJson && { plan: JSON.parse(planJson) }) };
  }

  findPaidRunByIdempotencyKey(keyId, idempotencyKey) {
    return this.db.prepare(`
      SELECT run.id, run.quote_id AS quoteId, quote.tool_id AS toolId, quote.input_hash AS inputHash
      FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
      WHERE run.key_id = ? AND run.idempotency_key = ?
    `).get(keyId, idempotencyKey) ?? null;
  }

  beginPaidRun({ keyId, quoteId, inputHash, idempotencyKey, authorization, guardPrincipal = null, beforeReserve }) {
    checkText(idempotencyKey, 'idempotencyKey', 255);
    return this.#writeTransaction(() => {
      if (authorization !== undefined && this.authenticate(authorization).id !== keyId) throw invalidKey();
      if (!this.db.prepare('SELECT 1 FROM gateway_keys WHERE id = ? AND revoked_at IS NULL').get(keyId)) throw invalidKey();
      const existing = this.db.prepare(`
        SELECT run.id, run.quote_id AS quoteId, quote.input_hash AS inputHash,
          COALESCE(run.guard_principal, (
            SELECT 'integration:' || action.integration_key_id FROM gateway_agent_actions AS action WHERE action.run_id = run.id
          )) AS guardPrincipal
        FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
        WHERE run.key_id = ? AND run.idempotency_key = ?
      `).get(keyId, idempotencyKey);
      if (existing) {
        if (existing.quoteId !== quoteId || existing.inputHash !== inputHash) {
          throw new AppError('The idempotency key belongs to a different quote or input.', { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
        }
        if (guardPrincipal && guardPrincipal !== existing.guardPrincipal
            && !(existing.guardPrincipal === null && guardPrincipal === 'ledger' && !this.isRegisteredAccount(keyId))) {
          throw new AppError('Use a new idempotency key for this Agent Guard check.', { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
        }
        return { run: this.getPaidRun(keyId, existing.id), replayed: true };
      }

      const quote = this.getQuote(keyId, quoteId);
      if (!quote) throw new AppError('Quote not found.', { code: 'QUOTE_NOT_FOUND', status: 404 });
      if (quote.inputHash !== inputHash) {
        throw new AppError('The run input differs from the quoted input.', { code: 'QUOTE_INPUT_MISMATCH', status: 409 });
      }
      const now = this.now().toISOString();
      if (quote.expiresAt <= now) throw new AppError('This quote has expired.', { code: 'QUOTE_EXPIRED', status: 409 });
      if (this.db.prepare('SELECT 1 FROM gateway_paid_runs WHERE quote_id = ?').get(quoteId)) {
        throw new AppError('This quote has already been used.', { code: 'QUOTE_CONSUMED', status: 409 });
      }
      beforeReserve?.(quote);
      this.requireIntegrationKey(keyId);
      const sandbox = quote.pricingVersion === SANDBOX_PRICING_VERSION;
      if (sandbox) this.#checkSandboxAllowance(keyId, now);
      assertCustomerRunBudget(this.db, keyId, quote.maxCostMicros, now);
      this.#ensureBalance(keyId);
      const minimumBalance = sandbox ? 0 : quote.maxCostMicros;
      const hold = this.db.prepare(`
        UPDATE gateway_balances SET available_micros = available_micros - ?, reserved_micros = reserved_micros + ?
        WHERE key_id = ? AND available_micros >= ?
      `).run(quote.maxCostMicros, quote.maxCostMicros, keyId, minimumBalance);
      if (hold.changes === 0) {
        throw new AppError('Add credits to cover this tool call.', { code: 'INSUFFICIENT_BALANCE', status: 402 });
      }
      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO gateway_paid_runs (id, key_id, quote_id, idempotency_key, guard_principal, status, started_at)
        VALUES (?, ?, ?, ?, ?, 'running', ?)
      `).run(id, keyId, quoteId, idempotencyKey, guardPrincipal, now);
      this.db.prepare('DELETE FROM gateway_pending_customer_quotes WHERE quote_id = ?').run(quoteId);
      this.db.prepare(`
        INSERT INTO gateway_balance_events (key_id, run_id, kind, available_delta_micros, reserved_delta_micros, created_at)
        VALUES (?, ?, 'reserve', ?, ?, ?)
      `).run(keyId, id, -quote.maxCostMicros, quote.maxCostMicros, now);
      return { run: this.getPaidRun(keyId, id), replayed: false };
    });
  }

  #checkSandboxAllowance(keyId, now) {
    const dayStart = `${now.slice(0, 10)}T00:00:00.000Z`;
    const { total } = this.db.prepare(`
      SELECT count(*) AS total FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
      WHERE run.key_id = ? AND quote.pricing_version = ? AND run.started_at >= ?
    `).get(keyId, SANDBOX_PRICING_VERSION, dayStart);
    if (total >= MAX_SANDBOX_RUNS_PER_DAY) {
      throw new AppError(`Test keys can make ${MAX_SANDBOX_RUNS_PER_DAY} runs per UTC day.`, { code: 'SANDBOX_DAILY_LIMIT', status: 429 });
    }
  }

  #settlePaidRun(keyId, run, { status, chargedMicros, httpStatus, result }, now) {
    if (chargedMicros > run.maxCostMicros) {
      throw new AppError('The final charge exceeds the quoted maximum.', { code: 'CHARGE_EXCEEDS_QUOTE', status: 409 });
    }
    const { json, omitted } = serializeResult(result);
    const releasedMicros = run.maxCostMicros - chargedMicros;
    this.db.prepare(`
      UPDATE gateway_balances SET available_micros = available_micros + ?, reserved_micros = reserved_micros - ?
      WHERE key_id = ?
    `).run(releasedMicros, run.maxCostMicros, keyId);
    this.db.prepare(`
      UPDATE gateway_paid_runs SET status = ?, charged_micros = ?, http_status = ?, result_json = ?,
        result_omitted = ?, finished_at = ? WHERE id = ?
    `).run(status, chargedMicros, httpStatus, json, Number(omitted), now, run.id);
    this.db.prepare(`
      INSERT INTO gateway_balance_events (key_id, run_id, kind, available_delta_micros, reserved_delta_micros, created_at)
      VALUES (?, ?, 'settle', ?, ?, ?)
    `).run(keyId, run.id, releasedMicros, -run.maxCostMicros, now);
    return this.getPaidRun(keyId, run.id);
  }

  finishPaidRun({ keyId, runId, status, chargedMicros, httpStatus, result = null, prepareResult, persistReceipt }) {
    checkMicros(chargedMicros, 'chargedMicros');
    if (!TERMINAL_RUN_STATUSES.has(status) || !Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus > 599) {
      throw new AppError('The run settlement status is invalid.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return this.#writeTransaction(() => {
      const run = this.getPaidRun(keyId, runId);
      if (!run) throw new AppError('Run not found.', { code: 'RUN_NOT_FOUND', status: 404 });
      if (run.status !== 'running') return run;
      const finalResult = prepareResult ? prepareResult(result) : result;
      const settled = this.#settlePaidRun(keyId, run, { status, chargedMicros, httpStatus, result: finalResult }, this.now().toISOString());
      persistReceipt?.(settled);
      return settled;
    });
  }

  recoverPaidRun({ keyId, runId, persistReceipt }) {
    return this.#writeTransaction(() => {
      const run = this.getPaidRun(keyId, runId);
      if (!run) throw new AppError('Run not found.', { code: 'RUN_NOT_FOUND', status: 404 });
      if (run.status !== 'running') {
        persistReceipt?.(run);
        return run;
      }
      const now = this.now();
      if (now.getTime() - Date.parse(run.startedAt) < RECOVERY_DELAY_MS) {
        throw new AppError('Allow five minutes for the run to finish before recovering it.', { code: 'RUN_RECOVERY_TOO_EARLY', status: 409 });
      }
      const settled = this.#settlePaidRun(keyId, run, {
        status: 'abandoned', chargedMicros: 0, httpStatus: 503,
        result: { error: { code: 'RUN_ABANDONED', message: 'The interrupted run was closed and the reserved balance was released.' } },
      }, now.toISOString());
      persistReceipt?.(settled);
      return settled;
    });
  }

  getPaidRun(keyId, id) {
    const run = runRecord(this.db.prepare(`
      SELECT ${RUN_COLUMNS}, run.result_json AS resultJson
      FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
      WHERE run.key_id = ? AND run.id = ?
    `).get(keyId, id));
    const cutoff = this.#resultCutoff();
    if (run?.result !== null && run?.finishedAt && cutoff && run.finishedAt <= cutoff) {
      return { ...run, result: null, resultOmitted: true };
    }
    return run;
  }

  #resultCutoff() {
    return this.resultTtlSeconds ? new Date(this.now().getTime() - this.resultTtlSeconds * 1000).toISOString() : null;
  }

  purgeExpiredResults() {
    const cutoff = this.#resultCutoff();
    if (!cutoff) return 0;
    return this.db.prepare(`
      UPDATE gateway_paid_runs SET result_json = NULL, result_omitted = 1
      WHERE finished_at <= ? AND result_json IS NOT NULL
    `).run(cutoff).changes;
  }

  getRunAttempts(keyId, runId) {
    return this.db.prepare(`
      SELECT provider, operation, status, attempted_at AS attemptedAt
      FROM gateway_calls WHERE key_id = ? AND run_id = ? ORDER BY id LIMIT 50
    `).all(keyId, runId).map((row) => ({ ...row }));
  }

  listPaidRuns(keyId, limit = 20) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new AppError('Run history limit must be between 1 and 50.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    return this.db.prepare(`
      SELECT ${RUN_COLUMNS} FROM gateway_paid_runs AS run JOIN gateway_quotes AS quote ON quote.id = run.quote_id
      WHERE run.key_id = ? ORDER BY run.started_at DESC, run.id DESC LIMIT ?
    `).all(keyId, limit).map(runRecord);
  }

  close() {
    this.db.close();
  }
}
