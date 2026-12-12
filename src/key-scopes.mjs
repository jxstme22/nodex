import { AppError } from './errors.mjs';

// What an API key may do. A key is a secret key (your servers) or an agent key (an AI agent you run), in
// live or test mode. Agent keys never change settings, and only a live secret key can. Keys created before
// scopes existed are stored without a list and keep every scope.
export const KEY_KINDS = Object.freeze(['secret', 'agent']);
export const KEY_MODES = Object.freeze(['live', 'test']);

export const SCOPES = Object.freeze({
  'runs:read': 'Balance, receipts, Playbook history, and diffs',
  'tools:run': 'Quote and run data tools',
  'playbooks:run': 'Quote and run Playbooks',
  'guard:run': 'Ask Agent Guard before acting',
  'approvals:read': 'Read approval requests and their decisions',
  'policy:read': 'Read the workspace policy',
  'watches:read': 'Read Playbook watches',
  'watches:write': 'Create, pause, and delete Playbook watches',
  'approvals:write': 'Approve or deny approval requests',
  'policy:write': 'Change the workspace policy',
  'webhooks:read': 'Read webhook endpoints and deliveries',
  'webhooks:write': 'Add, change, test, and resend webhooks',
});
export const ALL_SCOPES = Object.freeze(Object.keys(SCOPES));

// Changing settings needs a live secret key.
export const SETTINGS_SCOPES = Object.freeze(['approvals:write', 'policy:write', 'webhooks:read', 'webhooks:write']);
// Watches bill the live workspace on a schedule, so a test key cannot create them.
const LIVE_ONLY_SCOPES = Object.freeze(['watches:write']);

export const DEFAULT_SCOPES = Object.freeze({
  secret: ALL_SCOPES,
  agent: Object.freeze(['runs:read', 'tools:run', 'playbooks:run', 'guard:run', 'approvals:read', 'policy:read']),
});

export function grantableScopes(kind, mode = 'live') {
  return ALL_SCOPES.filter((scope) => {
    if (SETTINGS_SCOPES.includes(scope) && (kind !== 'secret' || mode !== 'live')) return false;
    if (LIVE_ONLY_SCOPES.includes(scope) && mode !== 'live') return false;
    return true;
  });
}

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

// Returns the normalized scope list for a new key, or throws if the key type cannot hold one of them.
export function normalizeScopes(scopes, { kind = 'secret', mode = 'live' } = {}) {
  if (!KEY_KINDS.includes(kind)) throw invalid(`kind must be ${KEY_KINDS.join(' or ')}.`);
  if (!KEY_MODES.includes(mode)) throw invalid(`mode must be ${KEY_MODES.join(' or ')}.`);
  const grantable = grantableScopes(kind, mode);
  if (scopes === undefined || scopes === null) return DEFAULT_SCOPES[kind].filter((scope) => grantable.includes(scope));
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > ALL_SCOPES.length || scopes.some((scope) => typeof scope !== 'string')) {
    throw invalid('scopes must be a non-empty list of scope names.');
  }
  const unknown = scopes.find((scope) => !ALL_SCOPES.includes(scope));
  if (unknown) throw invalid(`Unknown scope: ${unknown}.`);
  const refused = scopes.find((scope) => !grantable.includes(scope));
  if (refused) {
    throw new AppError(`A ${mode} ${kind} key cannot hold ${refused}. Changing settings needs a live secret key.`, {
      code: 'SCOPE_NOT_GRANTABLE', status: 400, details: { scope: refused, kind, mode },
    });
  }
  return ALL_SCOPES.filter((scope) => scopes.includes(scope));
}

export function hasScope(credential, scope) {
  if (!credential?.scopes) return true;
  return credential.scopes.includes(scope);
}

export function requireScope(credential, scope) {
  if (hasScope(credential, scope)) return credential;
  const settings = SETTINGS_SCOPES.includes(scope) && (credential.kind !== 'secret' || credential.mode === 'test');
  throw new AppError(settings
    ? `This ${credential.mode === 'test' ? 'test' : credential.kind} key cannot change settings. Use a live secret key or the dashboard.`
    : `This key does not have the ${scope} scope.`, {
    code: settings ? 'SECRET_KEY_REQUIRED' : 'INSUFFICIENT_SCOPE', status: 403, details: { required: scope },
  });
}

// The scope a quote or run needs, by what the tool is.
export function runScope(definition, guardId) {
  if (definition?.id === guardId) return 'guard:run';
  return definition?.kind === 'playbook' ? 'playbooks:run' : 'tools:run';
}
