import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { AppError } from './errors.mjs';

const PASSWORD_OPTIONS = { N: 2 ** 15, r: 8, p: 3, maxmem: 40 * 1024 * 1024 };
const PASSWORD_VERSION = 'scrypt-1';
const PASSWORD_HASH_BYTES = 32;
const PASSWORD_SALT_BYTES = 16;
const MAX_CONCURRENT_PASSWORD_JOBS = 2;
const DUMMY_SALT = randomBytes(PASSWORD_SALT_BYTES);
const DUMMY_DIGEST = randomBytes(PASSWORD_HASH_BYTES);
const deriveKey = promisify(scrypt);
let activePasswordJobs = 0;

const ACCOUNT_ACCESS_LIMITS = Object.freeze({ signIn: { source: 40, email: 12 }, register: { source: 10, email: 5 } });

function invalidCredentials() {
  return new AppError('Check your email and password and try again.', { code: 'INVALID_CUSTOMER_CREDENTIALS', status: 401 });
}

function invalidInput(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

export function normalizeCustomerEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return null;
  const email = value.trim().toLowerCase();
  const [local, domain, ...rest] = email.split('@');
  if (rest.length || !local || !domain || local.length > 64 || local.includes('..') || local.startsWith('.') || local.endsWith('.')) return null;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return null;
  const labels = domain.split('.');
  if (labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return email;
}

function isSupportedPassword(value) {
  return typeof value === 'string' && value.isWellFormed()
    && Buffer.byteLength(value) <= 1024 && [...value].length >= 15;
}

async function hashPassword(password) {
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const digest = await deriveKey(password, salt, PASSWORD_HASH_BYTES, PASSWORD_OPTIONS);
  return `${PASSWORD_VERSION}$${salt.toString('base64url')}$${digest.toString('base64url')}`;
}

async function verifyPassword(password, encoded) {
  const [version, saltData, digestData] = encoded?.split('$') ?? [];
  const usable = version === PASSWORD_VERSION && /^[\w-]{22}$/.test(saltData) && /^[\w-]{43}$/.test(digestData);
  const salt = usable ? Buffer.from(saltData, 'base64url') : DUMMY_SALT;
  const expected = usable ? Buffer.from(digestData, 'base64url') : DUMMY_DIGEST;
  const digest = await deriveKey(password, salt, PASSWORD_HASH_BYTES, PASSWORD_OPTIONS);
  return timingSafeEqual(digest, expected) && usable;
}

async function withPasswordJob(work) {
  if (activePasswordJobs >= MAX_CONCURRENT_PASSWORD_JOBS) {
    throw new AppError('Account sign-in is busy. Try again shortly.', { code: 'CUSTOMER_AUTH_BUSY', status: 503 });
  }
  activePasswordJobs += 1;
  try {
    return await work();
  } finally {
    activePasswordJobs -= 1;
  }
}

function requireAttempt(store, action, email, clientAddress) {
  const source = isIP(clientAddress) ? clientAddress.toLowerCase().replace(/^::ffff:(?=\d)/, '') : 'unknown';
  const limits = ACCOUNT_ACCESS_LIMITS[action];
  if (!store.consumeAuthAttempts([
    { subject: `${action}/source/${source}`, limit: limits.source },
    { subject: `${action}/email/${email}`, limit: limits.email },
  ])) {
    throw new AppError('Too many account attempts. Try again in 15 minutes.', {
      code: 'CUSTOMER_AUTH_RATE_LIMITED', status: 429, details: { retryAfterSeconds: 900 },
    });
  }
}

export async function authenticateCustomerPassword(store, { email, password, clientAddress }) {
  if (!email || !isSupportedPassword(password)) throw invalidCredentials();
  return withPasswordJob(async () => {
    requireAttempt(store, 'signIn', email, clientAddress);
    const credential = store.getAccountCredential(email);
    if (!await verifyPassword(password, credential?.passwordHash)) throw invalidCredentials();
    return credential.id;
  });
}

export function createCustomerIdentity({ store, monthlyLimit }) {
  if (!Number.isSafeInteger(monthlyLimit) || monthlyLimit < 1) throw new Error('Customer accounts require a positive monthly provider-call limit.');

  return {
    async register({ email: rawEmail, password, name: rawName } = {}, { clientAddress, replacesToken } = {}) {
      const email = normalizeCustomerEmail(rawEmail);
      if (!email) throw invalidInput('Enter a valid email address.');
      if (!isSupportedPassword(password)) throw invalidInput('Use a password of at least 15 characters and at most 1,024 bytes.');
      const name = typeof rawName === 'string' ? rawName.trim() : rawName;
      if (name !== undefined && (typeof name !== 'string' || !name || name.length > 100 || !name.isWellFormed() || /\p{Cc}/u.test(name))) {
        throw invalidInput('Enter a workspace name between 1 and 100 characters.');
      }
      return withPasswordJob(async () => {
        requireAttempt(store, 'register', email, clientAddress);
        const passwordHash = await hashPassword(password);
        return store.createRegisteredAccount({ name: name ?? 'Personal workspace', email, passwordHash, monthlyLimit }, replacesToken);
      });
    },

    async signIn({ email: rawEmail, password } = {}, { clientAddress, replacesToken } = {}) {
      const email = normalizeCustomerEmail(rawEmail);
      const id = await authenticateCustomerPassword(store, { email, password, clientAddress });
      return store.createRegisteredSession(id, replacesToken);
    },
  };
}
