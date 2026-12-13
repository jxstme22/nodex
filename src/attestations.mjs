import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJson, sha256Hex } from './canonical.mjs';

// Signed run receipts. Every settled paid run gets an Ed25519 signature over its receipt fields and
// the SHA-256 of its result, so an agent can prove later what TracePier returned and charged.
export const ATTESTATION_VERSION = 1;
export const ATTESTATION_DOMAIN = 'nodex-attestation-v1.';
// Human approvals of Agent Guard reviews are signed under their own domain, so a run receipt can never
// pass as an approval or the reverse.
export const APPROVAL_DOMAIN = 'nodex-approval-v1.';

export function initializeAttestations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_run_attestations (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES gateway_paid_runs(id),
      key_id TEXT NOT NULL REFERENCES gateway_keys(id),
      attestation_json TEXT NOT NULL
    ) STRICT;
  `);
}

function loadOrCreateKey(path) {
  if (!path) return generateKeyPairSync('ed25519').privateKey;
  if (existsSync(path)) return createPrivateKey(readFileSync(path, 'utf8'));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let descriptor;
  try {
    descriptor = openSync(path, 'wx', 0o600);
    writeSync(descriptor, pem);
  } catch (error) {
    if (error.code === 'EEXIST') return createPrivateKey(readFileSync(path, 'utf8'));
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  return privateKey;
}

export function rawPublicKey(publicKey) {
  return Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
}

export function createAttestor({ keyPath = '', issuer = '' } = {}) {
  const privateKey = loadOrCreateKey(keyPath);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The attestation key must be an Ed25519 private key.');
  const publicKey = createPublicKey(privateKey);
  const raw = rawPublicKey(publicKey);
  const kid = sha256Hex(raw).slice(0, 16);
  return {
    kid,
    publicKeys() {
      return {
        issuer: issuer || null,
        keys: [{ kid, alg: 'Ed25519', publicKey: raw.toString('base64url'), publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) }],
        signing: `Ed25519 signature over the UTF-8 bytes of "${ATTESTATION_DOMAIN}" followed by the canonical JSON of payload (keys sorted at every level, no whitespace). payload.resultHash is SHA-256 hex of the canonical JSON of run.result.`,
      };
    },
    attest(payload, signedAt = new Date().toISOString(), domain = ATTESTATION_DOMAIN) {
      const signature = sign(null, Buffer.from(domain + canonicalJson(payload)), privateKey).toString('base64url');
      return { version: ATTESTATION_VERSION, alg: 'Ed25519', kid, signedAt, ...(domain !== ATTESTATION_DOMAIN && { domain }), payload, signature };
    },
  };
}

export function resultHash(result) {
  return sha256Hex(canonicalJson(result ?? null));
}

export function persistRunAttestation(store, attestor, keyId, run, quote) {
  const existing = store.db.prepare('SELECT attestation_json AS json FROM gateway_run_attestations WHERE key_id = ? AND run_id = ?').get(keyId, run.id);
  if (existing) return JSON.parse(existing.json);
  if (run.status === 'running' || run.result === undefined) return null;
  const attestation = attestor.attest({
    runId: run.id, quoteId: run.quoteId, toolId: run.toolId, toolVersion: quote?.plan?.toolVersion ?? null,
    status: run.status, httpStatus: run.httpStatus, chargedMicros: run.chargedMicros, currency: 'USD',
    pricingVersion: run.pricingVersion, inputHash: quote?.inputHash ?? null,
    resultHash: run.resultOmitted ? null : resultHash(run.result), startedAt: run.startedAt, finishedAt: run.finishedAt,
  });
  store.db.prepare('INSERT INTO gateway_run_attestations (run_id, key_id, attestation_json) VALUES (?, ?, ?)').run(run.id, keyId, JSON.stringify(attestation));
  return attestation;
}

// Verifies an attestation against published keys. With result, also checks it is the attested result.
export function verifyAttestation(attestation, keys, result, { domain = ATTESTATION_DOMAIN } = {}) {
  if (!attestation || typeof attestation !== 'object' || attestation.alg !== 'Ed25519' || typeof attestation.signature !== 'string' || !attestation.payload) {
    return { valid: false, reason: 'malformed' };
  }
  const key = keys.find(({ kid }) => kid === attestation.kid);
  if (!key) return { valid: false, reason: 'unknown_key' };
  let valid = false;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.publicKey }, format: 'jwk' });
    valid = verify(null, Buffer.from(domain + canonicalJson(attestation.payload)), publicKey, Buffer.from(attestation.signature, 'base64url'));
  } catch {
    valid = false;
  }
  return {
    valid,
    ...(!valid && { reason: 'bad_signature' }),
    ...(result !== undefined && { resultMatches: valid && resultHash(result) === attestation.payload.resultHash }),
  };
}
