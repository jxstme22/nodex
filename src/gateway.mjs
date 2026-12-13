import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

// When managed CoinGecko is disabled, a workspace can bring its own key. A run resolves one source
// and never tries the operator key after the workspace key stops working.
export function createGateway({ store, client, access, providerKeys = null, poolWatchStore = null }) {
  function accessFor(keyId) {
    if (access.coingecko?.enabled || !providerKeys) return access;
    const selection = providerKeys.selection(keyId, 'coingecko');
    if (!selection) return access;
    return { ...access, coingecko: { ...access.coingecko, enabled: true, configured: selection.usable, workspaceKey: selection } };
  }

  function clientForRun(keyId, id, states = accessFor(keyId)) {
    const workspaceKey = states.coingecko?.workspaceKey;
    const coinGecko = workspaceKey ? providerKeys.coinGeckoClient(keyId, workspaceKey.revision) : null;
    function requireAccess(provider) {
      const state = states[provider];
      if (!state.enabled) {
        throw new AppError(`${state.name} is not enabled for managed access.`, { code: 'MANAGED_PROVIDER_DISABLED', status: 403 });
      }
      if (!state.configured) {
        throw new AppError(`${state.name} is not configured by the gateway operator.`, { code: 'MANAGED_PROVIDER_UNAVAILABLE', status: 503 });
      }
    }

    async function meter(provider, operation, invoke) {
      requireAccess(provider);
      const call = store.reserveCall({ keyId, provider, operation, runId: id });
      let status = 'failed';
      try {
        const result = await invoke();
        status = 'success';
        return result;
      } finally {
        store.finishCall(call, { status });
      }
    }

    async function jupiterCall(toolId, invoke) {
      requireAccess('jupiter');
      const reserve = call => meter('jupiter', toolId, call);
      if ('dispatch' in client.jupiter && typeof client.jupiter.dispatch === 'function') return client.jupiter.dispatch(reserve, invoke);
      return reserve(() => invoke(client.jupiter));
    }

    async function solanaCall(toolId, method, ...args) {
      requireAccess('solana');
      const reserve = invoke => meter('solana', toolId, invoke);
      if (client.solana && 'withMeter' in client.solana && typeof client.solana.withMeter === 'function') return client.solana.withMeter(reserve)[method](...args);
      return reserve(() => client.solana[method](...args));
    }

    return {
      poolWatch: !states.coingecko?.workspaceKey && access.coingecko?.enabled && access.coingecko.configured
        ? poolWatchStore?.forOwner(keyId) : undefined,
      get: async (path, query, { toolId } = {}) => {
        if (workspaceKey && !coinGecko) {
          throw new AppError('Your CoinGecko key could not be read. Add it again in the dashboard.', { code: 'PROVIDER_KEY_UNUSABLE', status: 409 });
        }
        return meter('coingecko', toolId, () => (coinGecko ?? client).get(path, query));
      },
      solana: {
        getSignaturesForAddress: (address, { toolId, ...options } = {}) => solanaCall(toolId, 'getSignaturesForAddress', address, options),
        getTransaction: (signature, { toolId } = {}) => solanaCall(toolId, 'getTransaction', signature),
        getMint: (address, { toolId } = {}) => solanaCall(toolId, 'getMint', address),
        getLargestAccounts: (address, { toolId } = {}) => solanaCall(toolId, 'getLargestAccounts', address),
        getSignatureStatuses: (signatures, { toolId } = {}) => solanaCall(toolId, 'getSignatureStatuses', signatures),
        getAccountMeta: (address, options, { toolId } = {}) => solanaCall(toolId, 'getAccountMeta', address, options),
        getSlot: ({ toolId } = {}) => solanaCall(toolId, 'getSlot'),
        getAccounts: (addresses, options, { toolId } = {}) => solanaCall(toolId, 'getAccounts', addresses, options),
        getTokenAccountsByOwner: (owner, programId, { toolId } = {}) => solanaCall(toolId, 'getTokenAccountsByOwner', owner, programId),
        getEpochInfo: ({ toolId } = {}) => solanaCall(toolId, 'getEpochInfo'),
        simulateTransaction: (transaction, options, { toolId } = {}) => solanaCall(toolId, 'simulateTransaction', transaction, options),
      },
      ...(client.jupiter && access.jupiter && {
        jupiter: {
          configured: Boolean(access.jupiter.enabled && access.jupiter.configured),
          getQuote: (request, { toolId } = {}) => jupiterCall(toolId, jupiter => jupiter.getQuote(request)),
          getToken: (mint, { toolId } = {}) => jupiterCall(toolId, jupiter => jupiter.getToken(mint)),
          getPrices: (mints, { toolId } = {}) => jupiterCall(toolId, jupiter => jupiter.getPrices(mints)),
          getLendTokens: ({ toolId } = {}) => jupiterCall(toolId, jupiter => jupiter.getLendTokens()),
        },
      }),
      ...(client.raydium && access.raydium && {
        raydium: {
          configured: Boolean(access.raydium.enabled && access.raydium.configured),
          getPoolsByMint: (mint, options, { toolId } = {}) => meter('raydium', toolId, () => client.raydium.getPoolsByMint(mint, options)),
        },
      }),
    };
  }

  return {
    access,
    accessFor,
    providerKeys,
    capabilities: { poolWatch: Boolean(poolWatchStore) },
    clientForRun,
    authenticate: (authorization) => store.authenticate(authorization),
    rankingUsage: (window) => store.rankingUsage(window),
    usage(authorization) {
      const key = store.authenticate(authorization);
      return store.usage(key.id);
    },
    startRun(authorization) {
      const key = store.authenticateCredential(authorization);
      if (key.accountId) {
        throw new AppError('Customer accounts require prepaid execution.', { code: 'QUOTE_REQUIRED', status: 409 });
      }
      const id = randomUUID();
      return { id, client: clientForRun(key.id, id) };
    },
  };
}
