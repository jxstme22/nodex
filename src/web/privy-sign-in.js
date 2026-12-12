import Privy, { InMemoryCache } from '@privy-io/js-sdk-core';

const redirectKeys = new Set(['privy:state_code', 'privy:code_verifier']);
const oauthLifetime = 10 * 60_000;
const oauthProviders = new Set(['google', 'github']);
const injectedWallets = new Map();

globalThis.window?.addEventListener('eip6963:announceProvider', ({ detail }) => {
  const { info, provider } = detail ?? {};
  if (typeof info?.uuid !== 'string' || typeof info.name !== 'string' || typeof provider?.request !== 'function') return;
  injectedWallets.set(info.uuid, { name: info.name.slice(0, 64), provider });
});
globalThis.window?.dispatchEvent(new Event('eip6963:requestProvider'));

export function walletChoices() {
  const choices = [...injectedWallets.values()];
  const legacy = window.ethereum;
  for (const provider of Array.isArray(legacy?.providers) ? legacy.providers : [legacy]) {
    if (typeof provider?.request !== 'function' || choices.some((choice) => choice.provider === provider)) continue;
    const name = provider.isPhantom ? 'Phantom' : provider.isCoinbaseWallet ? 'Coinbase Wallet' : provider.isMetaMask ? 'MetaMask' : 'Browser wallet';
    choices.push({ name, provider });
  }
  return choices;
}

function createRedirectStorage(appId) {
  const prefix = `cryptonode:${appId}:oauth:`;
  const memory = new InMemoryCache();
  const read = (key) => sessionStorage.getItem(prefix + key) ?? undefined;
  const write = (key, value) => sessionStorage.setItem(prefix + key, String(value));
  const remove = (key) => sessionStorage.removeItem(prefix + key);
  return {
    adapter: {
      get: (key) => redirectKeys.has(key) ? read(key) : memory.get(key),
      put: (key, value) => redirectKeys.has(key) ? write(key, value) : memory.put(key, value),
      del: (key) => redirectKeys.has(key) ? remove(key) : memory.del(key),
      getKeys: () => [...memory.getKeys(), ...[...redirectKeys].filter((key) => read(key))],
    },
    begin(provider, tool) {
      write('provider', provider);
      write('expires', Date.now() + oauthLifetime);
      if (tool) write('tool', tool);
    },
    provider() {
      return Date.now() < Number(read('expires')) ? read('provider') : undefined;
    },
    tool: () => read('tool'),
    clear() {
      for (const key of [...redirectKeys, 'provider', 'expires', 'tool']) remove(key);
    },
  };
}

export function createPrivySignIn({ appId, clientId }) {
  const redirect = createRedirectStorage(appId);
  const privy = new Privy({
    appId,
    ...(clientId && { clientId }),
    storage: redirect.adapter,
    sessions: { cookieWriteBehavior: 'never' },
  });
  let ready;

  function initialize() {
    ready ??= privy.initialize().catch((error) => {
      ready = undefined;
      throw error;
    });
    return ready;
  }

  async function accessToken() {
    const token = await privy.getAccessToken();
    if (!token) throw new Error('Sign-in could not finish. Try again.');
    return token;
  }

  return {
    async sendCode(email) {
      await initialize();
      const result = await privy.auth.email.sendCode(email);
      if (!result.success) throw new Error('The verification code could not be sent. Try again.');
    },

    async signIn(email, code) {
      await initialize();
      await privy.auth.email.loginWithCode(email, code);
      return accessToken();
    },

    async startOAuth(provider, tool) {
      if (!oauthProviders.has(provider)) throw new Error('Choose Google or GitHub to sign in.');
      await initialize();
      try {
        redirect.clear();
        redirect.begin(provider, tool);
        const { url } = await privy.auth.oauth.generateURL(provider, new URL('/login', location.origin).href);
        const destination = new URL(url);
        if (destination.protocol !== 'https:') throw new Error('Invalid sign-in URL.');
        location.assign(destination.href);
      } catch {
        try { redirect.clear(); } catch {}
        throw new Error(`Could not start ${provider === 'github' ? 'GitHub' : 'Google'} sign-in. Try again.`);
      }
    },

    async finishOAuth({ code, state, error }) {
      try {
        const provider = redirect.provider();
        if (!oauthProviders.has(provider)) throw new Error('This sign-in expired. Start again.');
        if (error || !code || !state) throw new Error('Sign-in was canceled. Choose a method to try again.');
        await initialize();
        try {
          await privy.auth.oauth.loginWithCode(code, state, provider);
        } catch {
          throw new Error('This sign-in could not be verified. Start again.');
        }
        return { token: await accessToken(), tool: redirect.tool() };
      } finally {
        redirect.clear();
      }
    },

    async signInWithWallet({ provider }) {
      await initialize();
      if (!privy.app.getConfig()?.wallet_auth) throw new Error('Ethereum wallet sign-in is unavailable.');
      const [address] = await provider.request({ method: 'eth_requestAccounts' });
      const chainHex = await provider.request({ method: 'eth_chainId' });
      const chainId = /^0x[0-9a-f]+$/i.test(chainHex) ? Number(BigInt(chainHex)) : 0;
      if (!/^0x[0-9a-f]{40}$/i.test(address) || !Number.isSafeInteger(chainId) || chainId < 1) {
        throw new Error('Choose a valid Ethereum wallet account and try again.');
      }
      const wallet = { address, chainId: `eip155:${chainId}`, connectorType: 'injected' };
      const { message } = await privy.auth.siwe.init(wallet, location.host, location.origin);
      const hex = Array.from(new TextEncoder().encode(message), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const signature = await provider.request({ method: 'personal_sign', params: [`0x${hex}`, address] });
      if (typeof signature !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(signature)) throw new Error('The wallet did not return a signature.');
      await privy.auth.siwe.loginWithSiwe(signature, wallet, message);
      return accessToken();
    },

    async signOut() {
      if (ready) await privy.auth.logout();
    },
  };
}
