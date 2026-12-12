import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { PrivyClient } from '@privy-io/node';
import { AppError } from './errors.mjs';
import { authenticateCustomerPassword, normalizeCustomerEmail } from './customer-identity.mjs';

const PRIVY_API = 'https://api.privy.io';
const DID_PATTERN = /^did:privy:[a-zA-Z0-9_-]{1,128}$/;
const JWT_PATTERN = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/;
const EXCHANGE_LIMIT = 60;
const MAX_ACTIVE_EXCHANGES = 8;

function invalidSession() {
  return new AppError('Your Privy sign-in expired or could not be verified. Sign in again.', {
    code: 'INVALID_PRIVY_SESSION', status: 401,
  });
}

function verifiedIdentityEmail(profile, subject) {
  if (profile?.id !== subject || profile.is_guest || !Array.isArray(profile.linked_accounts)) throw invalidSession();
  const verified = profile.linked_accounts.filter((account) => Number.isFinite(account?.verified_at) && account.verified_at > 0);
  const email = verified
    .filter((account) => account.type === 'email')
    .map((account) => normalizeCustomerEmail(account.address))
    .find(Boolean);
  const supported = verified.some((account) => (
    (['google_oauth', 'github_oauth'].includes(account.type) && typeof account.subject === 'string' && account.subject.length > 0)
    || (account.type === 'wallet' && account.connector_type !== 'embedded'
      && (account.chain_type === 'ethereum' ? /^0x[\da-f]{40}$/i.test(account.address)
        : account.chain_type === 'solana' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(account.address)))
  ));
  if (!email && !supported) {
    throw new AppError('Use a verified email, Google account, GitHub account, or wallet to sign in.', {
      code: 'PRIVY_VERIFIED_IDENTITY_REQUIRED', status: 403,
    });
  }
  return email;
}

export function createPrivyIdentity({
  store, appId, appSecret, monthlyLimit, signupCreditMicros = 0,
  client = new PrivyClient({ appId, appSecret, apiUrl: PRIVY_API, timeout: 5_000, maxRetries: 0 }),
}) {
  if (!Number.isSafeInteger(monthlyLimit) || monthlyLimit < 1) throw new Error('Privy accounts require a positive monthly provider-call limit.');
  let activeExchanges = 0;

  return {
    appId,
    async signIn({ accessToken, legacyPassword } = {}, { clientAddress, replacesToken } = {}) {
      if (typeof accessToken !== 'string' || accessToken.length > 4_096 || !JWT_PATTERN.test(accessToken)) throw invalidSession();
      if (activeExchanges >= MAX_ACTIVE_EXCHANGES) {
        throw new AppError('Sign-in is temporarily busy. Try again shortly.', { code: 'CUSTOMER_AUTH_BUSY', status: 503 });
      }
      const source = isIP(clientAddress) ? clientAddress.toLowerCase().replace(/^::ffff:(?=\d)/, '') : 'unknown';
      if (!store.consumeAuthAttempts([{ subject: `privy/signIn/${source}`, limit: EXCHANGE_LIMIT }])) {
        throw new AppError('Too many sign-in attempts. Try again in 15 minutes.', {
          code: 'CUSTOMER_AUTH_RATE_LIMITED', status: 429, details: { retryAfterSeconds: 900 },
        });
      }
      activeExchanges++;
      try {
        let claims;
        try {
          claims = await client.utils().auth().verifyAccessToken(accessToken);
        } catch {
          throw invalidSession();
        }
        const subject = claims.user_id;
        const now = Math.floor(Date.now() / 1_000);
        if (!DID_PATTERN.test(subject) || claims.app_id !== appId
          || claims.expiration <= now || claims.issued_at > now + 60 || claims.expiration <= claims.issued_at) throw invalidSession();

        let profile;
        try {
          profile = await client.users()._get(subject);
        } catch (error) {
          if (error.status === 404) throw invalidSession();
          throw new AppError('Privy is temporarily unavailable. Try signing in again shortly.', { code: 'PRIVY_UNAVAILABLE', status: 503 });
        }
        const email = verifiedIdentityEmail(profile, subject);
        if (!email && legacyPassword !== undefined) {
          throw new AppError('Verify your email to link an existing workspace.', { code: 'PRIVY_VERIFIED_EMAIL_REQUIRED', status: 403 });
        }
        const migrationKeyId = legacyPassword === undefined
          ? undefined
          : await authenticateCustomerPassword(store, { email, password: legacyPassword, clientAddress });
        return store.createPrivySession({ appId, subject, email, monthlyLimit, migrationKeyId, signupCreditMicros }, replacesToken);
      } finally {
        activeExchanges--;
      }
    },
  };
}

let browserBundle;
export function buildPrivyBrowserModule() {
  browserBundle ??= import('esbuild').then(async ({ build }) => {
    const entry = fileURLToPath(new URL('./web/privy-sign-in.js', import.meta.url));
    const result = await build({
      entryPoints: [entry], bundle: true, write: false,
      platform: 'browser', format: 'esm', target: 'es2022', minify: true, legalComments: 'inline',
    });
    return Buffer.from(result.outputFiles[0].contents);
  });
  return browserBundle;
}
