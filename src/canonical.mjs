import { createHash } from 'node:crypto';
export { canonicalJson } from './canonical-json.mjs';

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}
