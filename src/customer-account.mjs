import { AppError } from './errors.mjs';

export const CUSTOMER_SESSION_COOKIE = 'tracepier_session';
export const CUSTOMER_SESSION_MAX_AGE = 7 * 24 * 60 * 60;
export const CUSTOMER_SESSION_PATTERN = /^cns_[a-zA-Z0-9_-]{43}$/;

function tokenFromCookie(header) {
  if (typeof header !== 'string') return undefined;
  const cookieName = /(?:^|;\s*)tracepier_session=/.test(header) ? CUSTOMER_SESSION_COOKIE : 'cryptonode_session';
  let token;
  for (const entry of header.split(';')) {
    const separator = entry.indexOf('=');
    if (separator < 0 || entry.slice(0, separator).trim() !== cookieName) continue;
    const candidate = entry.slice(separator + 1).trim();
    if (token || !CUSTOMER_SESSION_PATTERN.test(candidate)) return undefined;
    token = candidate;
  }
  return token;
}

export function createCustomerAccount({ store, privyIdentity }) {
  const privyAppId = privyIdentity?.appId;
  return {
    signInWithPrivy(credentials, clientAddress, existingCookieHeader) {
      return privyIdentity.signIn(credentials, { clientAddress, replacesToken: tokenFromCookie(existingCookieHeader) });
    },

    signOut(cookieHeader) {
      store.revokeCustomerSession(tokenFromCookie(cookieHeader));
    },

    session(cookieHeader) {
      return privyAppId ? store.getCustomerSession(tokenFromCookie(cookieHeader), privyAppId) : null;
    },

    authorizationFor(cookieHeader) {
      return privyAppId ? store.authorizeCustomerSession(tokenFromCookie(cookieHeader), privyAppId) : undefined;
    },

    dashboard(authorization, { days = 7 } = {}) {
      if (days !== 7 && days !== 30) {
        throw new AppError('Dashboard days must be 7 or 30.', { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const { id } = store.authorize(authorization, 'runs:read');
      return {
        balance: store.getBalance(id),
        signupCredit: store.getSignupCredit(id),
        usage: store.usage(id),
        activity: store.dashboardActivity(id, days),
      };
    },
  };
}
