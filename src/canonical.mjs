import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';

// Deterministic JSON: object keys sorted at every level. Used for input hashes, result hashes, and signatures.
export function canonicalJson(value, depth = 0) {
  if (depth > 20) throw new AppError('arguments exceed the maximum nesting depth.', { code: 'INVALID_ARGUMENT', status: 400 });
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(',')}]`;
  const entries = Object.keys(value).filter((key) => value[key] !== undefined).sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`);
  return `{${entries.join(',')}}`;
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}
