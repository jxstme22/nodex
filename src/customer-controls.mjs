import { AppError } from './errors.mjs';

const MAX_MICROS = Number.MAX_SAFE_INTEGER;
const DAY_MS = 86_400_000;
const EMPTY_LIMITS = Object.freeze({ dailyLimitMicros: null, perCallLimitMicros: null });

export function initializeCustomerControls(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_customer_budgets (
      key_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_keys(id),
      daily_limit_micros INTEGER CHECK (daily_limit_micros BETWEEN 0 AND ${MAX_MICROS}),
      per_call_limit_micros INTEGER CHECK (per_call_limit_micros BETWEEN 0 AND ${MAX_MICROS})
    ) STRICT;
  `);
}

function getLimits(db, keyId) {
  return db.prepare(`
    SELECT daily_limit_micros AS dailyLimitMicros, per_call_limit_micros AS perCallLimitMicros
    FROM gateway_customer_budgets WHERE key_id = ?
  `).get(keyId) ?? EMPTY_LIMITS;
}

function utcDay(now) {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { startsAt: new Date(start).toISOString(), resetsAt: new Date(start + DAY_MS).toISOString() };
}

function sumDailyBudget(db, keyId, { startsAt, resetsAt }) {
  const query = db.prepare(`
    SELECT coalesce(sum(run.charged_micros), 0) AS spentMicros,
      coalesce(sum(quote.max_cost_micros), 0) AS heldMicros
    FROM gateway_paid_runs AS run
    LEFT JOIN gateway_quotes AS quote ON quote.id = run.quote_id AND run.status = 'running'
    WHERE run.key_id = ? AND run.started_at >= ? AND run.started_at < ?
  `);
  query.setReadBigInts(true);
  return query.get(keyId, startsAt, resetsAt);
}

function safeTotal(value) {
  return Math.min(Number(value), MAX_MICROS);
}

function remainingBudget(limit, { spentMicros, heldMicros }) {
  const remaining = BigInt(limit) - spentMicros - heldMicros;
  return remaining > 0n ? remaining : 0n;
}

export function getCustomerBudgets(store, keyId) {
  const { dailyLimitMicros, perCallLimitMicros } = getLimits(store.db, keyId);
  const day = utcDay(store.now());
  const usage = sumDailyBudget(store.db, keyId, day);
  return {
    dailyLimitMicros,
    perCallLimitMicros,
    day: {
      timeZone: 'UTC', ...day,
      spentMicros: safeTotal(usage.spentMicros),
      heldMicros: safeTotal(usage.heldMicros),
      remainingMicros: dailyLimitMicros === null ? null : Number(remainingBudget(dailyLimitMicros, usage)),
    },
  };
}

export function setCustomerBudgets(store, keyId, input) {
  const validLimit = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'dailyLimitMicros') || !Object.hasOwn(input, 'perCallLimitMicros')
    || !validLimit(input.dailyLimitMicros) || !validLimit(input.perCallLimitMicros)) {
    throw new AppError('Provide dailyLimitMicros and perCallLimitMicros as whole USD micros or null.', {
      code: 'INVALID_ARGUMENT', status: 400,
    });
  }
  store.db.prepare(`
    INSERT INTO gateway_customer_budgets (key_id, daily_limit_micros, per_call_limit_micros) VALUES (?, ?, ?)
    ON CONFLICT (key_id) DO UPDATE SET
      daily_limit_micros = excluded.daily_limit_micros,
      per_call_limit_micros = excluded.per_call_limit_micros
  `).run(keyId, input.dailyLimitMicros, input.perCallLimitMicros);
  return getCustomerBudgets(store, keyId);
}

// Run within the same SQLite transaction as the new reservation.
export function assertCustomerRunBudget(db, keyId, maxCostMicros, nowIso) {
  if (maxCostMicros === 0) return;
  const { dailyLimitMicros, perCallLimitMicros } = getLimits(db, keyId);
  if (perCallLimitMicros !== null && maxCostMicros > perCallLimitMicros) {
    throw new AppError('This run would exceed your per-call budget.', {
      code: 'PER_CALL_BUDGET_EXCEEDED', status: 409,
      details: { maxCostMicros, limitMicros: perCallLimitMicros },
    });
  }
  if (dailyLimitMicros === null) return;
  const day = utcDay(new Date(nowIso));
  const usage = sumDailyBudget(db, keyId, day);
  const remainingMicros = Number(remainingBudget(dailyLimitMicros, usage));
  if (maxCostMicros > remainingMicros) {
    throw new AppError('This run would exceed your remaining daily budget.', {
      code: 'DAILY_BUDGET_EXCEEDED', status: 409,
      details: { maxCostMicros, limitMicros: dailyLimitMicros, remainingMicros, resetsAt: day.resetsAt },
    });
  }
}
