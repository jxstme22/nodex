import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { AppError } from './errors.mjs';
import { recordAudit } from './workspace-controls.mjs';

// MCP sign-in with OAuth 2.1 (authorization code + PKCE S256, dynamic client registration).
//
// An MCP client that connects to /mcp/oauth without a key gets 401 with the protected-resource
// metadata URL. It registers itself, sends the person to /oauth/authorize, and the person signs in to
// the dashboard and chooses what the client gets: by default an agent key with a daily limit. The token
// endpoint then issues an ordinary TracePier integration key (cnk_...) tagged with the client ID, so every
// existing control (scopes, limits, approvals, pause, revoke) applies to it unchanged.
export const OAUTH_LIMITS = Object.freeze({ requestTtlMs: 10 * 60_000, codeTtlMs: 5 * 60_000, keyDays: 90, maxClients: 2_000 });
const REGISTRATIONS_PER_SOURCE = 20;
const AUTHORIZATIONS_PER_SOURCE = 90;
const UNUSED_CLIENT_LIMIT = 1_500;
const PENDING_AUTHORIZATIONS_PER_CLIENT = 40;
const CLIENT_ID = /^nxc_[A-Za-z0-9_-]{22}$/;
const REQUEST_ID = /^[a-f0-9-]{36}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

const oauthError = (error, description, status = 400) => new AppError(description, { code: error, status, details: { oauthError: error } });
const sha256 = (value) => createHash('sha256').update(value).digest('base64url');

function rateLimited() {
  return new AppError('Too many requests. Try again later.', {
    code: 'OAUTH_RATE_LIMITED', status: 429, details: { oauthError: 'temporarily_unavailable', retryAfterSeconds: 900 },
  });
}

export function initializeOAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_oauth_clients (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      redirect_uris_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS gateway_oauth_requests (
      id TEXT PRIMARY KEY NOT NULL,
      client_id TEXT NOT NULL REFERENCES gateway_oauth_clients(id) ON DELETE CASCADE,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      state TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gateway_oauth_requests_client ON gateway_oauth_requests(client_id);

    CREATE TABLE IF NOT EXISTS gateway_oauth_codes (
      code_hash TEXT PRIMARY KEY NOT NULL,
      client_id TEXT NOT NULL REFERENCES gateway_oauth_clients(id) ON DELETE CASCADE,
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      grant_json TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    ) STRICT;
  `);
}

// Redirect URIs: HTTPS anywhere, or plain HTTP to a loopback address (native and CLI clients).
function checkRedirectUri(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw oauthError('invalid_redirect_uri', 'Each redirect URI must be an absolute URL.');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (value.length > 512 || url.hash || url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw oauthError('invalid_redirect_uri', 'Redirect URIs must use HTTPS, or HTTP to a loopback address, without a fragment or credentials.');
  }
  return value;
}

export function createOAuth({ store, now = () => store.now() }) {
  const db = store.db;

  function admitSource(action, clientAddress, limit) {
    const source = isIP(clientAddress) ? clientAddress.toLowerCase().replace(/^::ffff:(?=\d)/, '') : 'unknown';
    if (!store.consumeAuthAttempts([{ subject: `oauth/${action}/${source}`, limit }])) throw rateLimited();
  }

  function getClient(id) {
    if (typeof id !== 'string' || !CLIENT_ID.test(id)) return null;
    const row = db.prepare('SELECT id, name, redirect_uris_json AS redirectUrisJson FROM gateway_oauth_clients WHERE id = ?').get(id);
    return row && { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirectUrisJson) };
  }

  function purge() {
    const at = now().toISOString();
    db.prepare('DELETE FROM gateway_oauth_requests WHERE expires_at <= ?').run(at);
    db.prepare('DELETE FROM gateway_oauth_codes WHERE expires_at <= ?').run(new Date(now().getTime() - 86_400_000).toISOString());
    // Clients registered but never used for a week are dropped. Registration is open, so this bounds the table.
    db.prepare('DELETE FROM gateway_oauth_clients WHERE last_used_at IS NULL AND created_at <= ?').run(new Date(now().getTime() - 7 * 86_400_000).toISOString());
  }

  return {
    metadata(origin) {
      return {
        resource: {
          resource: `${origin}/mcp/oauth`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
          resource_name: 'TracePier',
          resource_documentation: `${origin}/SKILL.md`,
        },
        server: {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          service_documentation: `${origin}/SKILL.md`,
        },
      };
    },

    // RFC 7591 dynamic registration for public clients.
    register(input = {}, clientAddress) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw oauthError('invalid_client_metadata', 'Send client metadata as a JSON object.');
      const uris = input.redirect_uris;
      if (!Array.isArray(uris) || !uris.length || uris.length > 5 || uris.some((uri) => typeof uri !== 'string')) {
        throw oauthError('invalid_redirect_uri', 'Send one to five redirect_uris.');
      }
      uris.forEach(checkRedirectUri);
      if (input.token_endpoint_auth_method && input.token_endpoint_auth_method !== 'none') {
        throw oauthError('invalid_client_metadata', 'TracePier registers public clients only: token_endpoint_auth_method must be none.');
      }
      const name = typeof input.client_name === 'string' && input.client_name.trim() ? input.client_name.trim().slice(0, 80) : 'MCP client';
      admitSource('register', clientAddress, REGISTRATIONS_PER_SOURCE);
      const id = `nxc_${randomBytes(16).toString('base64url')}`;
      const createdAt = now();
      store.transaction(() => {
        purge();
        const { total, unused } = db.prepare('SELECT count(*) AS total, count(*) FILTER (WHERE last_used_at IS NULL) AS unused FROM gateway_oauth_clients').get();
        if (total >= OAUTH_LIMITS.maxClients || unused >= UNUSED_CLIENT_LIMIT) {
          throw oauthError('temporarily_unavailable', 'Too many pending client registrations. Try again later.', 503);
        }
        db.prepare('INSERT INTO gateway_oauth_clients (id, name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)').run(id, name, JSON.stringify(uris), createdAt.toISOString());
      });
      return {
        client_id: id, client_name: name, redirect_uris: uris, client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
        grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none',
      };
    },

    // Validates /oauth/authorize and stores the request until the person decides in the dashboard.
    // Errors before the redirect URI is trusted are shown to the person, never redirected.
    startAuthorization(query, clientAddress) {
      const client = getClient(query.get('client_id'));
      if (!client) throw oauthError('invalid_client', 'Unknown client. Register it first.');
      const redirectUri = query.get('redirect_uri') ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : null);
      if (!redirectUri || !client.redirectUris.includes(redirectUri)) throw oauthError('invalid_request', 'redirect_uri does not match a registered URI.');
      const fail = (error, description) => ({ redirect: withParams(redirectUri, { error, error_description: description, state: query.get('state') }) });
      if (query.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
      if (query.get('code_challenge_method') !== 'S256' || !CHALLENGE.test(query.get('code_challenge') ?? '')) {
        return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
      }
      const state = query.get('state');
      if (state && state.length > 512) return fail('invalid_request', 'state is too long.');
      admitSource('authorize', clientAddress, AUTHORIZATIONS_PER_SOURCE);
      const id = randomUUID();
      const at = now();
      store.transaction(() => {
        purge();
        if (!getClient(client.id)) throw oauthError('invalid_client', 'Unknown client. Register it first.');
        const { pending } = db.prepare('SELECT count(*) AS pending FROM gateway_oauth_requests WHERE client_id = ?').get(client.id);
        if (pending >= PENDING_AUTHORIZATIONS_PER_CLIENT) throw rateLimited();
        db.prepare(`
          INSERT INTO gateway_oauth_requests (id, client_id, redirect_uri, code_challenge, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, client.id, redirectUri, query.get('code_challenge'), state, at.toISOString(), new Date(at.getTime() + OAUTH_LIMITS.requestTtlMs).toISOString());
      });
      return { requestId: id };
    },

    // What the consent screen shows.
    describeRequest(id) {
      const row = REQUEST_ID.test(id ?? '') && db.prepare(`
        SELECT request.id, request.redirect_uri AS redirectUri, request.expires_at AS expiresAt, client.name AS clientName
        FROM gateway_oauth_requests AS request JOIN gateway_oauth_clients AS client ON client.id = request.client_id
        WHERE request.id = ? AND request.expires_at > ?
      `).get(id, now().toISOString());
      if (!row) throw new AppError('This sign-in request expired. Start again from your MCP client.', { code: 'OAUTH_REQUEST_NOT_FOUND', status: 404 });
      return { id: row.id, clientName: row.clientName, redirectHost: new URL(row.redirectUri).host, expiresAt: row.expiresAt };
    },

    // The signed-in person approves (with the key settings they chose) or denies.
    decide(keyId, id, input = {}, { actor = 'dashboard' } = {}) {
      const allowed = ['decision', 'kind', 'mode', 'dailyActionLimitMicros', 'approvalAboveMicros'];
      if (!input || typeof input !== 'object' || Object.keys(input).some((field) => !allowed.includes(field))) {
        throw new AppError(`Send ${allowed.join(', ')}.`, { code: 'INVALID_ARGUMENT', status: 400 });
      }
      if (!['approve', 'deny'].includes(input.decision)) throw new AppError('decision must be approve or deny.', { code: 'INVALID_ARGUMENT', status: 400 });
      const request = REQUEST_ID.test(id ?? '') && db.prepare(`
        SELECT id, client_id AS clientId, redirect_uri AS redirectUri, code_challenge AS codeChallenge, state FROM gateway_oauth_requests WHERE id = ? AND expires_at > ?
      `).get(id, now().toISOString());
      if (!request) throw new AppError('This sign-in request expired. Start again from your MCP client.', { code: 'OAUTH_REQUEST_NOT_FOUND', status: 404 });
      if (input.decision === 'deny') {
        if (!db.prepare('DELETE FROM gateway_oauth_requests WHERE id = ?').run(id).changes) {
          throw new AppError('This sign-in request expired. Start again from your MCP client.', { code: 'OAUTH_REQUEST_NOT_FOUND', status: 404 });
        }
        return { redirect: withParams(request.redirectUri, { error: 'access_denied', error_description: 'The person declined the connection.', state: request.state }) };
      }
      const grant = {
        kind: input.kind ?? 'agent', mode: input.mode ?? 'live',
        dailyActionLimitMicros: input.dailyActionLimitMicros ?? null, approvalAboveMicros: input.approvalAboveMicros ?? null,
      };
      // Validate the key settings now, so a bad choice fails on the consent screen instead of at the token endpoint.
      store.validateIntegrationKeySettings(grant);
      if (!db.prepare('DELETE FROM gateway_oauth_requests WHERE id = ?').run(id).changes) {
        throw new AppError('This sign-in request expired. Start again from your MCP client.', { code: 'OAUTH_REQUEST_NOT_FOUND', status: 404 });
      }
      const code = randomBytes(32).toString('base64url');
      db.prepare(`
        INSERT INTO gateway_oauth_codes (code_hash, client_id, key_id, redirect_uri, code_challenge, grant_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(sha256(code), request.clientId, keyId, request.redirectUri, request.codeChallenge, JSON.stringify(grant),
        new Date(now().getTime() + OAUTH_LIMITS.codeTtlMs).toISOString());
      recordAudit(store, keyId, { actor, action: 'oauth.approved', target: request.clientId, details: grant });
      return { redirect: withParams(request.redirectUri, { code, state: request.state }) };
    },

    // POST /oauth/token: exchange the code (once) for a TracePier key.
    exchange(form) {
      if (form.get('grant_type') !== 'authorization_code') throw oauthError('unsupported_grant_type', 'Only authorization_code is supported.');
      const code = form.get('code') ?? '';
      const verifier = form.get('code_verifier') ?? '';
      if (!VERIFIER.test(verifier)) throw oauthError('invalid_request', 'code_verifier is required (PKCE).');
      const row = db.prepare(`
        SELECT code_hash AS codeHash, client_id AS clientId, key_id AS keyId, redirect_uri AS redirectUri, code_challenge AS codeChallenge,
          grant_json AS grantJson, expires_at AS expiresAt, used_at AS usedAt
        FROM gateway_oauth_codes WHERE code_hash = ?
      `).get(sha256(code));
      const at = now();
      if (!row || row.usedAt || row.expiresAt <= at.toISOString()) throw oauthError('invalid_grant', 'The code is invalid, expired, or already used.');
      const clientId = form.get('client_id');
      if ((clientId && clientId !== row.clientId) || (form.get('redirect_uri') && form.get('redirect_uri') !== row.redirectUri)) {
        throw oauthError('invalid_grant', 'client_id or redirect_uri does not match the authorization.');
      }
      if (sha256(verifier) !== row.codeChallenge) throw oauthError('invalid_grant', 'code_verifier does not match the code challenge.');
      const grant = JSON.parse(row.grantJson);
      if (!store.supportsKeyMode(grant.mode ?? 'live')) {
        throw oauthError('invalid_grant', 'Start a new connection to authorize a live key.');
      }
      const claimed = db.prepare('UPDATE gateway_oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(at.toISOString(), row.codeHash);
      if (claimed.changes !== 1) throw oauthError('invalid_grant', 'The code was already used.');
      const client = getClient(row.clientId);
      const key = store.createIntegrationKey(row.keyId, {
        label: `${client?.name ?? 'MCP client'} (MCP)`, expiresInDays: OAUTH_LIMITS.keyDays, oauthClientId: row.clientId,
        kind: grant.kind, mode: grant.mode,
        ...(grant.kind === 'agent' && { dailyActionLimitMicros: grant.dailyActionLimitMicros ?? undefined, approvalAboveMicros: grant.approvalAboveMicros ?? undefined }),
      });
      db.prepare('UPDATE gateway_oauth_clients SET last_used_at = ? WHERE id = ?').run(at.toISOString(), row.clientId);
      recordAudit(store, row.keyId, { actor: `oauth:${client?.name ?? row.clientId}`, action: 'key.created', target: key.id, details: { label: key.label, kind: key.kind, mode: key.mode, oauthClientId: row.clientId } });
      return {
        access_token: key.token, token_type: 'Bearer', expires_in: OAUTH_LIMITS.keyDays * 86_400,
        scope: key.scopes.join(' '),
      };
    },
  };
}

function withParams(uri, params) {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params)) if (value != null && value !== '') url.searchParams.set(name, value);
  return url.toString();
}
