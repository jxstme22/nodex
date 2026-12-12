import { AppError } from './errors.mjs';

// Workspace policies: rules the gateway applies to every Playbook result for one workspace.
// The run is still delivered and charged; the result carries policy.outcome so an agent can stop.
export const MAX_POLICY_RULES = 25;
const RULE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const SIGNAL_ID = /^[a-z0-9][a-z0-9_:.-]{0,95}$/i;
export const POLICY_SEVERITIES = ['ok', 'info', 'unknown', 'warning', 'critical'];
export const POLICY_RISK_LEVELS = ['low', 'unknown', 'elevated', 'high'];
const ACTIONS = ['block', 'warn'];
const CONDITIONS = ['riskLevelAtLeast', 'signal', 'status', 'checkDisagrees'];

export function initializePolicies(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_policies (
      key_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_keys(id),
      rules_json TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      updated_at TEXT NOT NULL
    ) STRICT;

    -- Every saved policy is kept as an unchangeable version, so a decision's policyVersion always resolves to its rules.
    CREATE TABLE IF NOT EXISTS gateway_policy_versions (
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      version INTEGER NOT NULL CHECK (version >= 1),
      rules_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT,
      PRIMARY KEY (key_id, version)
    ) STRICT;
    INSERT INTO gateway_policy_versions (key_id, version, rules_json, created_at, created_by)
      SELECT key_id, version, rules_json, updated_at, NULL FROM gateway_policies WHERE true
      ON CONFLICT (key_id, version) DO NOTHING;
  `);
}

function invalid(message) {
  return new AppError(message, { code: 'INVALID_POLICY', status: 400 });
}

export function validatePolicyRules(input, { isPlaybook = () => true } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => key !== 'rules')) {
    throw invalid('Send { "rules": [...] }.');
  }
  const { rules } = input;
  if (!Array.isArray(rules) || rules.length > MAX_POLICY_RULES) throw invalid(`rules must be an array of at most ${MAX_POLICY_RULES} rules.`);
  const seen = new Set();
  return rules.map((rule, index) => {
    const where = `rules[${index}]`;
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw invalid(`${where} must be an object.`);
    const unknown = Object.keys(rule).find((key) => !['id', 'action', 'playbooks', 'when'].includes(key));
    if (unknown) throw invalid(`${where} has an unsupported field: ${unknown}.`);
    if (typeof rule.id !== 'string' || !RULE_ID.test(rule.id) || seen.has(rule.id)) throw invalid(`${where}.id must be a unique name of letters, numbers, - or _.`);
    seen.add(rule.id);
    if (!ACTIONS.includes(rule.action)) throw invalid(`${where}.action must be block or warn.`);
    let playbooks = null;
    if (rule.playbooks !== undefined) {
      if (!Array.isArray(rule.playbooks) || !rule.playbooks.length || rule.playbooks.length > 20 || rule.playbooks.some((id) => typeof id !== 'string' || !isPlaybook(id))) {
        throw invalid(`${where}.playbooks must list registered Playbook IDs.`);
      }
      playbooks = [...new Set(rule.playbooks)];
    }
    const when = rule.when;
    if (!when || typeof when !== 'object' || Array.isArray(when)) throw invalid(`${where}.when must be an object.`);
    const conditions = Object.keys(when).filter((key) => CONDITIONS.includes(key));
    const extra = Object.keys(when).find((key) => !CONDITIONS.includes(key) && key !== 'severityAtLeast');
    if (extra) throw invalid(`${where}.when has an unsupported field: ${extra}.`);
    if (conditions.length !== 1) throw invalid(`${where}.when needs exactly one of ${CONDITIONS.join(', ')}.`);
    const [condition] = conditions;
    const normalized = { id: rule.id, action: rule.action, ...(playbooks && { playbooks }) };
    if (condition === 'riskLevelAtLeast') {
      if (!POLICY_RISK_LEVELS.includes(when.riskLevelAtLeast) || when.severityAtLeast !== undefined) throw invalid(`${where}.when.riskLevelAtLeast must be one of ${POLICY_RISK_LEVELS.join(', ')}.`);
      return { ...normalized, when: { riskLevelAtLeast: when.riskLevelAtLeast } };
    }
    if (condition === 'signal') {
      const severityAtLeast = when.severityAtLeast ?? 'warning';
      if (typeof when.signal !== 'string' || !SIGNAL_ID.test(when.signal) || !POLICY_SEVERITIES.includes(severityAtLeast)) {
        throw invalid(`${where}.when.signal must be a signal ID, with severityAtLeast one of ${POLICY_SEVERITIES.join(', ')}.`);
      }
      return { ...normalized, when: { signal: when.signal, severityAtLeast } };
    }
    if (when.severityAtLeast !== undefined) throw invalid(`${where}.when.severityAtLeast only applies to signal rules.`);
    if (condition === 'status') {
      if (!['partial', 'complete'].includes(when.status)) throw invalid(`${where}.when.status must be partial or complete.`);
      return { ...normalized, when: { status: when.status } };
    }
    if (when.checkDisagrees !== true) throw invalid(`${where}.when.checkDisagrees must be true.`);
    return { ...normalized, when: { checkDisagrees: true } };
  });
}

export function getPolicy(store, keyId) {
  const row = store.db.prepare('SELECT rules_json AS rulesJson, version, updated_at AS updatedAt FROM gateway_policies WHERE key_id = ?').get(keyId);
  return row ? { version: row.version, updatedAt: row.updatedAt, rules: JSON.parse(row.rulesJson) } : { version: 0, updatedAt: null, rules: [] };
}

export function setPolicy(store, keyId, input, options = {}) {
  const rules = validatePolicyRules(input, options);
  const now = store.now().toISOString();
  return store.transaction(() => {
    const { version } = store.db.prepare(`
      INSERT INTO gateway_policies (key_id, rules_json, version, updated_at) VALUES (?, ?, 1, ?)
      ON CONFLICT (key_id) DO UPDATE SET rules_json = excluded.rules_json, version = gateway_policies.version + 1, updated_at = excluded.updated_at
      RETURNING version
    `).get(keyId, JSON.stringify(rules), now);
    store.db.prepare(`
      INSERT INTO gateway_policy_versions (key_id, version, rules_json, created_at, created_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (key_id, version) DO NOTHING
    `).run(keyId, version, JSON.stringify(rules), now, options.actor ?? null);
    options.onSaved?.(version, rules);
    return getPolicy(store, keyId);
  });
}

export function listPolicyVersions(store, keyId, { limit = 50 } = {}) {
  return store.db.prepare(`
    SELECT version, rules_json AS rulesJson, created_at AS createdAt, created_by AS createdBy FROM gateway_policy_versions
    WHERE key_id = ? ORDER BY version DESC LIMIT ?
  `).all(keyId, Math.min(Math.max(Number(limit) || 50, 1), 200)).map(({ rulesJson, ...row }) => ({ ...row, rules: JSON.parse(rulesJson) }));
}

export function getPolicyVersion(store, keyId, version) {
  if (!Number.isSafeInteger(version) || version < 1) throw invalid('version must be a positive whole number.');
  const row = store.db.prepare(`
    SELECT version, rules_json AS rulesJson, created_at AS createdAt, created_by AS createdBy FROM gateway_policy_versions WHERE key_id = ? AND version = ?
  `).get(keyId, version);
  if (!row) throw new AppError('Policy version not found.', { code: 'POLICY_VERSION_NOT_FOUND', status: 404 });
  const { rulesJson, ...rest } = row;
  return { ...rest, rules: JSON.parse(rulesJson) };
}

const atLeast = (list, value, floor) => list.indexOf(value) >= list.indexOf(floor);

function matchRule(rule, data) {
  const { when } = rule;
  if (when.riskLevelAtLeast) {
    return data.riskLevel && atLeast(POLICY_RISK_LEVELS, data.riskLevel, when.riskLevelAtLeast)
      ? `riskLevel is ${data.riskLevel}` : null;
  }
  if (when.signal) {
    const found = data.signals?.find(({ id }) => id === when.signal);
    return found && atLeast(POLICY_SEVERITIES, found.severity, when.severityAtLeast) ? `${found.id} is ${found.severity}: ${found.title}` : null;
  }
  if (when.status) return data.status === when.status ? `status is ${data.status}` : null;
  const disagree = data.checks?.filter(({ agree }) => agree === false) ?? [];
  return disagree.length ? `sources disagree on ${disagree.map(({ field, subject }) => (subject ? `${field} (${subject})` : field)).join(', ')}` : null;
}

// Returns null when the workspace has no rule for this Playbook, so results stay unchanged.
// toolIds may list several IDs (Agent Guard passes its own ID and the Playbook it ran).
export function evaluatePolicy(policy, toolIds, result) {
  const data = result?.data;
  const ids = [toolIds].flat();
  if (!policy?.rules?.length || !data?.playbook || !['complete', 'partial'].includes(result.status)) return null;
  const rules = policy.rules.filter((rule) => !rule.playbooks || rule.playbooks.some((id) => ids.includes(id)));
  if (!rules.length) return null;
  const matched = rules.map((rule) => ({ rule, reason: matchRule(rule, data) })).filter(({ reason }) => reason)
    .map(({ rule, reason }) => ({ ruleId: rule.id, action: rule.action, reason: reason.slice(0, 300) }));
  const outcome = matched.some(({ action }) => action === 'block') ? 'block' : matched.length ? 'warn' : 'pass';
  return { version: policy.version, outcome, matched, evaluatedRules: rules.length };
}

const VERDICTS = { block: 'deny', warn: 'review', pass: 'allow' };

// Agent Guard verdict: default rules plus the workspace policy. Neither can loosen the other.
export function guardDecision(result, { defaultRules, workspace }) {
  const data = result?.data;
  if (!data?.playbook || !['complete', 'partial'].includes(result?.status)) {
    return { verdict: 'review', reasons: ['The check could not complete, so the action was not cleared.'], matched: [], source: 'default', policyVersion: workspace?.version ?? null };
  }
  const defaults = evaluatePolicy({ version: 0, rules: defaultRules }, [], result);
  const matched = [...(defaults?.matched ?? []), ...(workspace?.matched ?? [])];
  const outcome = matched.some(({ action }) => action === 'block') ? 'block' : matched.length ? 'warn' : 'pass';
  return {
    verdict: VERDICTS[outcome],
    reasons: matched.length ? matched.map(({ reason }) => reason) : ['No rule matched. Every signal is ok or informational.'],
    matched,
    source: workspace ? 'default+workspace' : 'default',
    policyVersion: workspace?.version ?? null,
  };
}
