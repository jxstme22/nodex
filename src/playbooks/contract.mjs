import { AppError } from '../errors.mjs';

// Shared output contract for every TracePier Playbook. Playbooks are deterministic,
// server-executed pipelines over registered tools. They never call an LLM and
// never return buy/sell advice: they return typed facts, graded signals, and the
// sources behind each signal.

export const PLAYBOOK_CONTRACT_VERSION = 1;
// Revision 2 adds the optional checks array. Revisions only add fields, so v1 readers keep working.
export const PLAYBOOK_CONTRACT_REVISION = 2;
export const SEVERITIES = Object.freeze(['critical', 'warning', 'unknown', 'info', 'ok']);
export const FORMATS = Object.freeze(['compact', 'full']);
export const FORMAT_SCHEMA = {
  type: 'string', enum: [...FORMATS], default: 'compact',
  description: 'compact returns summary, signals, and coverage. full also returns the normalized source details.',
};
const ATTRIBUTION = { label: 'Market data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' };
const RISK_BASIS = 'riskLevel is the most severe signal: high if any critical, elevated if any warning, unknown if a core signal could not be read, otherwise low. It describes observed data, not a recommendation.';

export function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

export function readFormat(value) {
  if (value === undefined) return 'compact';
  if (!FORMATS.includes(value)) throw invalid('format must be compact or full.');
  return value;
}

export function ensureKeys(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('arguments must be a JSON object.');
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length) throw invalid(`Unsupported argument: ${unknown[0]}.`);
}

export function signal({ id, severity, title, value = null, threshold = null, sources = [], core = false }) {
  if (!SEVERITIES.includes(severity)) throw new Error(`Invalid signal severity: ${severity}`);
  return { id, severity, title, value, threshold, sources, ...(core && { core: true }) };
}

// A cross-source check: the same field read from two or more independent sources.
// values maps a source id to what that source reported (null when it had no answer).
// agree is null when fewer than two sources answered.
export function check({ field, values, agree, spreadPct = null, tolerancePct = null, subject = null, note = null }) {
  return {
    field, values, agree,
    ...(spreadPct !== null && { spreadPct }),
    ...(tolerancePct !== null && { tolerancePct }),
    ...(subject !== null && { subject }),
    ...(note !== null && { note }),
  };
}

// Compares numbers reported by several sources. spreadPct is (max - min) / |mean| * 100.
export function compareNumbers(field, values, { tolerancePct, subject = null, note = null } = {}) {
  const present = Object.values(values).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (present.length < 2) return check({ field, values, agree: null, tolerancePct, subject, note });
  const mean = present.reduce((total, value) => total + value, 0) / present.length;
  const spread = mean === 0 ? (Math.max(...present) === Math.min(...present) ? 0 : Infinity)
    : ((Math.max(...present) - Math.min(...present)) / Math.abs(mean)) * 100;
  const spreadPct = Number.isFinite(spread) ? round(spread, 4) : null;
  return check({ field, values, agree: spreadPct !== null && spreadPct <= tolerancePct, spreadPct, tolerancePct, subject, note });
}

// Compares exact values (booleans, strings, null-able states) reported by several sources.
export function compareValues(field, values, { subject = null, note = null } = {}) {
  const present = Object.values(values).filter((value) => value !== null && value !== undefined);
  return check({ field, values, agree: present.length < 2 ? null : present.every((value) => value === present[0]), subject, note });
}

export function riskLevel(signals) {
  if (signals.some(({ severity }) => severity === 'critical')) return 'high';
  if (signals.some(({ severity }) => severity === 'warning')) return 'elevated';
  if (signals.some(({ severity, core }) => core && severity === 'unknown')) return 'unknown';
  return 'low';
}

export function sortSignals(signals) {
  return [...signals].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

export function compactCoverage(coverage) {
  return coverage.map(({ id, toolId, source, provider, status, requestId, fetchedAt, error }) => ({
    id: id ?? toolId ?? source, provider: provider ?? null, status, requestId: requestId ?? null, fetchedAt: fetchedAt ?? null,
    ...(error && { error }),
  }));
}

export function coverageStatus(coverage, { coreIds }) {
  const byId = new Map(coverage.map((item) => [item.id ?? item.toolId, item]));
  const core = coreIds.map((id) => byId.get(id));
  if (core.every((item) => item?.status !== 'success')) return 'failed';
  if (coverage.every((item) => item.status === 'success')) return 'complete';
  return 'partial';
}

export function playbookResult(definition, { status, subject, summary, signals, checks = [], coverage, caveats = [], details, format }) {
  const generatedAt = new Date().toISOString();
  const ordered = sortSignals(signals);
  const data = {
    playbook: { id: definition.id, name: definition.name, version: definition.playbookVersion, contract: PLAYBOOK_CONTRACT_VERSION, revision: PLAYBOOK_CONTRACT_REVISION },
    status,
    subject,
    riskLevel: status === 'failed' ? 'unknown' : riskLevel(ordered),
    riskBasis: RISK_BASIS,
    summary,
    signals: ordered,
    checks,
    coverage: format === 'full' ? coverage : compactCoverage(coverage),
    caveats: [...caveats, 'Signals describe data at fetch time. They are not investment advice or a guarantee of safety.'],
    format,
    generatedAt,
    attribution: ATTRIBUTION,
    ...(format === 'full' && details !== undefined && { details }),
  };
  return { status, data, meta: { provider: 'tracepier', fetchedAt: generatedAt, playbook: true } };
}

export function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function round(value, digits = 2) {
  return value === null || value === undefined ? null : Number(value.toFixed(digits));
}

// JSON Schema (2020-12) for run.result.data of every Playbook. Published at GET /v1/playbooks.
export const PLAYBOOK_OUTPUT_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://tracepier.fun/schemas/playbook-result-v1.json',
  title: 'TracePier Playbook result (contract v1)',
  type: 'object',
  required: ['playbook', 'status', 'subject', 'riskLevel', 'riskBasis', 'summary', 'signals', 'coverage', 'caveats', 'format', 'generatedAt'],
  properties: {
    playbook: {
      type: 'object', required: ['id', 'name', 'version', 'contract'],
      properties: { id: { type: 'string' }, name: { type: 'string' }, version: { type: 'integer' }, contract: { const: PLAYBOOK_CONTRACT_VERSION }, revision: { type: 'integer' } },
    },
    status: { enum: ['complete', 'partial', 'no_data', 'failed'] },
    subject: { type: 'object' },
    riskLevel: { enum: ['high', 'elevated', 'unknown', 'low'] },
    riskBasis: { type: 'string' },
    summary: { type: 'object' },
    checks: {
      type: 'array',
      description: 'Cross-source checks: the same field as reported by each source, and whether they agree. Added in revision 2 of contract 1; older results omit it.',
      items: {
        type: 'object', required: ['field', 'values', 'agree'],
        properties: {
          field: { type: 'string' }, values: { type: 'object' }, agree: { type: ['boolean', 'null'] },
          spreadPct: { type: ['number', 'null'] }, tolerancePct: { type: ['number', 'null'] }, subject: { type: 'string' }, note: { type: 'string' },
        },
      },
    },
    signals: {
      type: 'array',
      items: {
        type: 'object', required: ['id', 'severity', 'title', 'sources'],
        properties: {
          id: { type: 'string' }, severity: { enum: [...SEVERITIES] }, title: { type: 'string' },
          value: {}, threshold: {}, sources: { type: 'array', items: { type: 'string' } }, core: { type: 'boolean' },
        },
      },
    },
    coverage: {
      type: 'array',
      items: { type: 'object', required: ['id', 'status'], properties: { id: { type: 'string' }, provider: { type: ['string', 'null'] }, status: { type: 'string' }, requestId: { type: ['string', 'null'] }, fetchedAt: { type: ['string', 'null'] }, error: { type: 'string' } } },
    },
    caveats: { type: 'array', items: { type: 'string' } },
    format: { enum: [...FORMATS] },
    generatedAt: { type: 'string', format: 'date-time' },
    attribution: { type: 'object' },
    details: { type: 'object' },
  },
});
