import { TracePierClient } from './index.mjs';

// elizaOS plugin: add tracepierGuardPlugin to the character's plugins and set TRACEPIER_API_KEY
// (and optionally TRACEPIER_BASE_URL) in the agent settings or environment.

const ADDRESS_SCHEMA = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };

function setting(runtime, key) {
  const value = runtime?.getSetting?.(key) ?? runtime?.getSetting?.(key.replace(/^TRACEPIER_/, 'NODEX_'));
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function createTracePierElizaPlugin({ client: fixedClient, ...options } = {}) {
  const clients = new WeakMap();
  const clientFor = (runtime) => {
    if (fixedClient) return fixedClient;
    if (clients.has(runtime)) return clients.get(runtime);
    const apiKey = setting(runtime, 'TRACEPIER_API_KEY') ?? options.apiKey;
    const client = new TracePierClient({ ...options, apiKey, ...(setting(runtime, 'TRACEPIER_BASE_URL') && { baseUrl: setting(runtime, 'TRACEPIER_BASE_URL') }) });
    clients.set(runtime, client);
    return client;
  };

  const guardAction = {
    name: 'TRACEPIER_GUARD',
    similes: ['CHECK_TRANSACTION', 'PREFLIGHT_TRANSACTION', 'CHECK_TRANSFER', 'CHECK_SWAP', 'IS_SAFE_TO_SIGN'],
    description: 'Before signing a Solana transaction, sending SOL or a token, or placing a swap, ask TracePier Agent Guard. It returns allow, review, or deny with reasons and a signed receipt. Never sign, send, or swap on review or deny without the user.',
    parameters: [
      { name: 'action', description: 'sign, transfer, or swap', required: true, schema: { type: 'string', enum: ['sign', 'transfer', 'swap'] } },
      { name: 'transaction', description: 'sign: base64 serialized transaction', schema: { type: 'string' } },
      { name: 'recipient', description: 'transfer: destination address', schema: ADDRESS_SCHEMA },
      { name: 'tokenAddress', description: 'transfer: token mint; omit for SOL', schema: ADDRESS_SCHEMA },
      { name: 'amount', description: 'transfer: amount in token units; swap: raw input amount', schema: { type: ['number', 'string'] } },
      { name: 'sender', description: 'transfer: sending wallet', schema: ADDRESS_SCHEMA },
      { name: 'inputMint', description: 'swap: mint paid', schema: ADDRESS_SCHEMA },
      { name: 'outputMint', description: 'swap: mint received', schema: ADDRESS_SCHEMA },
      { name: 'slippageBps', description: 'swap: slippage in basis points', schema: { type: 'integer' } },
    ],
    validate: async (runtime) => Boolean(fixedClient ?? setting(runtime, 'TRACEPIER_API_KEY') ?? options.apiKey),
    handler: async (runtime, _message, _state, handlerOptions, callback) => {
      const params = Object.fromEntries(Object.entries(handlerOptions?.parameters ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== ''));
      try {
        const { decision, run } = await clientFor(runtime).guard(params);
        const text = `TracePier Agent Guard: ${decision.verdict}. ${decision.reasons.join(' ')}`;
        await callback?.({ text, actions: ['TRACEPIER_GUARD'] });
        return {
          success: true, text,
          values: { tracepierVerdict: decision.verdict },
          data: { decision, runId: run.id, attestation: run.attestation ?? null },
        };
      } catch (error) {
        const text = `TracePier Agent Guard could not check this: ${error.message}`;
        await callback?.({ text, actions: ['TRACEPIER_GUARD'] });
        return { success: false, text, error: error.message, values: { tracepierVerdict: 'review' } };
      }
    },
    examples: [[
      { name: '{{user1}}', content: { text: 'Send 25 USDC to CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ' } },
      { name: '{{agent}}', content: { text: 'Checking the transfer with TracePier Agent Guard first.', actions: ['TRACEPIER_GUARD'] } },
    ]],
  };

  return {
    name: 'tracepier-guard',
    description: 'TracePier Agent Guard: allow, review, or deny before an agent signs, sends, or swaps on Solana.',
    actions: [guardAction],
  };
}

export const tracepierGuardPlugin = createTracePierElizaPlugin();
export default tracepierGuardPlugin;
