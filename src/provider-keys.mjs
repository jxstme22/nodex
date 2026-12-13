import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { CoinGeckoClient } from './coingecko-client.mjs';
import { AppError } from './errors.mjs';
import { recordAudit } from './workspace-controls.mjs';

// Bring your own provider key. A workspace can store its own CoinGecko API key, and live runs that read
// CoinGecko then use that key, so TracePier sells its own work on top of the data and never resells CoinGecko
// access. Keys are encrypted at rest with AES-256-GCM under a server secret kept next to the database, and
// each ciphertext is bound to its workspace and provider. A key is never returned, logged, or put in a receipt.

export const PROVIDER_KEY_PROVIDERS = Object.freeze({ coingecko: 'CoinGecko' });

// CoinGecko serves paid keys and free Demo keys from different hosts with different headers.
export const COINGECKO_PLANS = Object.freeze({
  pro: Object.freeze({ baseUrl: 'https://pro-api.coingecko.com/api/v3', keyHeader: 'x-cg-pro-api-key', probe: '/key' }),
  demo: Object.freeze({ baseUrl: 'https://api.coingecko.com/api/v3', keyHeader: 'x-cg-demo-api-key', probe: '/ping' }),
});

const SECRET_BYTES = 32;
const NONCE_BYTES = 12;
const KEY_PATTERN = /^[A-Za-z0-9_-]{10,128}$/;

export function initializeProviderKeys(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_provider_keys (
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      provider TEXT NOT NULL CHECK (provider IN ('coingecko')),
      plan TEXT NOT NULL CHECK (plan IN ('pro', 'demo')),
      plan_name TEXT,
      masked_key TEXT NOT NULL,
      secret_id TEXT NOT NULL,
      nonce BLOB NOT NULL,
      ciphertext BLOB NOT NULL,
      tag BLOB NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (key_id, provider)
    ) STRICT;
  `);
}

// The secret file holds 32 random bytes in base64. It is created once with mode 600, like the attestation key.
// Without a path the secret lives in memory, so stored keys do not survive a restart (tests and :memory: only).
export function loadOrCreateSecret(path) {
  if (!path) return randomBytes(SECRET_BYTES);
  const read = () => {
    const secret = Buffer.from(readFileSync(path, 'utf8').trim(), 'base64');
    if (secret.length !== SECRET_BYTES) throw new Error('The provider key secret file must hold 32 bytes in base64.');
    return secret;
  };
  if (existsSync(path)) return read();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const secret = randomBytes(SECRET_BYTES);
  let descriptor;
  try {
    descriptor = openSync(path, 'wx', 0o600);
    writeSync(descriptor, `${secret.toString('base64')}\n`);
  } catch (error) {
    if (error.code === 'EEXIST') return read();
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  return secret;
}

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function requireProvider(provider) {
  if (!Object.hasOwn(PROVIDER_KEY_PROVIDERS, provider)) {
    throw new AppError('TracePier accepts your own key for CoinGecko only.', { code: 'UNKNOWN_PROVIDER', status: 404 });
  }
}

function maskKey(apiKey) {
  return `${apiKey.slice(0, 3)}…${apiKey.slice(-4)}`;
}

function keyRevision(row) {
  return createHash('sha256').update(row.nonce).update(row.tag).update(row.ciphertext).digest('hex');
}

export function createProviderKeys({ store, secret, fetchImpl = fetch, timeoutMs = 10_000 }) {
  if (!Buffer.isBuffer(secret) || secret.length !== SECRET_BYTES) throw new Error('A 32-byte provider key secret is required.');
  initializeProviderKeys(store.db);
  const secretId = createHash('sha256').update('nodex-provider-keys-v1.').update(secret).digest('hex').slice(0, 16);
  const clients = new Map();

  const additionalData = (keyId, provider) => Buffer.from(`nodex-provider-key-v1.${keyId}.${provider}`);

  function encrypt(keyId, provider, apiKey) {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', secret, nonce);
    cipher.setAAD(additionalData(keyId, provider));
    const ciphertext = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
    return { nonce, ciphertext, tag: cipher.getAuthTag() };
  }

  function decrypt(row) {
    if (row.secretId !== secretId) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', secret, row.nonce);
      decipher.setAAD(additionalData(row.keyId, row.provider));
      decipher.setAuthTag(row.tag);
      return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  function readRow(keyId, provider) {
    return store.db.prepare(`
      SELECT key_id AS keyId, provider, plan, plan_name AS planName, masked_key AS maskedKey, secret_id AS secretId,
        nonce, ciphertext, tag, created_at AS createdAt, updated_at AS updatedAt
      FROM gateway_provider_keys WHERE key_id = ? AND provider = ?
    `).get(keyId, provider);
  }

  // usable is false when the server secret changed since the key was saved. Add the key again to fix it.
  function describe(row) {
    return {
      provider: row.provider, name: PROVIDER_KEY_PROVIDERS[row.provider], plan: row.plan, planName: row.planName ?? null,
      maskedKey: row.maskedKey, createdAt: row.createdAt, updatedAt: row.updatedAt, usable: row.secretId === secretId,
    };
  }

  async function probe(plan, apiKey) {
    const { baseUrl, keyHeader, probe: path } = COINGECKO_PLANS[plan];
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'GET', headers: { accept: 'application/json', [keyHeader]: apiKey },
        signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
    } catch {
      return { status: 0 };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { status: response.status };
    }
    try {
      return { status: response.status, body: JSON.parse(await response.text()) };
    } catch {
      return { status: response.status, body: null };
    }
  }

  // Paid keys answer /key on the pro host. Demo keys are rejected there and answer /ping on the public host.
  async function detectCoinGeckoPlan(apiKey) {
    const pro = await probe('pro', apiKey);
    if (pro.status === 200) {
      const name = typeof pro.body?.plan === 'string' ? pro.body.plan.trim().slice(0, 40) : '';
      return { plan: 'pro', planName: name || null };
    }
    const demo = await probe('demo', apiKey);
    if (demo.status === 200) return { plan: 'demo', planName: 'Demo' };
    if ([pro.status, demo.status].includes(429)) {
      throw new AppError('CoinGecko is rate limiting key checks. Try again in a minute.', { code: 'PROVIDER_KEY_UNVERIFIED', status: 503 });
    }
    if ([400, 401, 403].includes(pro.status) && [400, 401, 403].includes(demo.status)) {
      throw new AppError('CoinGecko did not accept this API key.', { code: 'PROVIDER_KEY_REJECTED', status: 400 });
    }
    throw new AppError('TracePier could not reach CoinGecko to check the key. Try again.', { code: 'PROVIDER_KEY_UNVERIFIED', status: 502 });
  }

  return {
    providers: PROVIDER_KEY_PROVIDERS,

    list(keyId) {
      return store.db.prepare(`
        SELECT provider, plan, plan_name AS planName, masked_key AS maskedKey, secret_id AS secretId, created_at AS createdAt, updated_at AS updatedAt
        FROM gateway_provider_keys WHERE key_id = ? ORDER BY provider
      `).all(keyId).map(describe);
    },

    // A saved key can be unusable after the server's encryption secret changes.
    has(keyId, provider) {
      const row = readRow(keyId, provider);
      return Boolean(row) && row.secretId === secretId;
    },

    selection(keyId, provider) {
      const row = readRow(keyId, provider);
      return row ? { usable: row.secretId === secretId, revision: keyRevision(row), updatedAt: row.updatedAt } : null;
    },

    // A CoinGecko client on the workspace's key, or null. Cached until the key changes.
    coinGeckoClient(keyId, expectedRevision) {
      const row = readRow(keyId, 'coingecko');
      if (!row || row.secretId !== secretId) return null;
      const revision = keyRevision(row);
      if (expectedRevision && revision !== expectedRevision) return null;
      const cached = clients.get(keyId);
      if (cached?.revision === revision) return cached.client;
      const apiKey = decrypt(row);
      if (!apiKey) return null;
      const { baseUrl, keyHeader } = COINGECKO_PLANS[row.plan];
      const client = new CoinGeckoClient({ apiKey, baseUrl, keyHeader, fetchImpl });
      clients.set(keyId, { revision, client });
      return client;
    },

    async set(keyId, provider, apiKey, { actor = 'dashboard' } = {}) {
      requireProvider(provider);
      const value = typeof apiKey === 'string' ? apiKey.trim() : '';
      if (!KEY_PATTERN.test(value)) throw invalid('Paste a CoinGecko API key: 10 to 128 letters, digits, hyphens, or underscores.');
      const { plan, planName } = await detectCoinGeckoPlan(value);
      const { nonce, ciphertext, tag } = encrypt(keyId, provider, value);
      const at = store.now().toISOString();
      const previous = readRow(keyId, provider);
      store.db.prepare(`
        INSERT INTO gateway_provider_keys (key_id, provider, plan, plan_name, masked_key, secret_id, nonce, ciphertext, tag, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (key_id, provider) DO UPDATE SET plan = excluded.plan, plan_name = excluded.plan_name, masked_key = excluded.masked_key,
          secret_id = excluded.secret_id, nonce = excluded.nonce, ciphertext = excluded.ciphertext, tag = excluded.tag, updated_at = excluded.updated_at
      `).run(keyId, provider, plan, planName, maskKey(value), secretId, nonce, ciphertext, tag, at, at);
      clients.delete(keyId);
      recordAudit(store, keyId, {
        actor, action: previous ? 'provider_key.replaced' : 'provider_key.added', target: provider, details: { plan, maskedKey: maskKey(value) },
      });
      return describe(readRow(keyId, provider));
    },

    remove(keyId, provider, { actor = 'dashboard' } = {}) {
      requireProvider(provider);
      const removed = store.db.prepare('DELETE FROM gateway_provider_keys WHERE key_id = ? AND provider = ?').run(keyId, provider).changes === 1;
      clients.delete(keyId);
      if (removed) recordAudit(store, keyId, { actor, action: 'provider_key.removed', target: provider });
      return { removed };
    },
  };
}
