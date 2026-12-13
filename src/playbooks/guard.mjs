import { PLAYBOOK_CONTRACT_REVISION, PLAYBOOK_CONTRACT_VERSION, ensureKeys, invalid, FORMAT_SCHEMA } from './contract.mjs';
import { PRE_TRADE } from './pre-trade.mjs';
import { TRANSFER_PREFLIGHT } from './transfer-preflight.mjs';
import { TX_PREFLIGHT } from './tx-preflight.mjs';

// Agent Guard: one Playbook an agent calls before it acts. It runs the right preflight for the action
// and the gateway adds a decision (allow, review, or deny) from default rules plus the workspace policy.
export const GUARD_ID = 'pb.solana.guard';

export const GUARD_ACTIONS = Object.freeze({
  sign: { delegate: TX_PREFLIGHT, keys: ['transaction'] },
  transfer: { delegate: TRANSFER_PREFLIGHT, keys: ['recipient', 'tokenAddress', 'amount', 'sender'] },
  swap: { delegate: PRE_TRADE, keys: ['inputMint', 'outputMint', 'amount', 'slippageBps'] },
});

// Applied to every guard run. Workspace policy rules are added on top and can only make the verdict stricter.
export const DEFAULT_GUARD_RULES = Object.freeze([
  { id: 'default-high-risk', action: 'block', when: { riskLevelAtLeast: 'high' } },
  { id: 'default-not-low-risk', action: 'warn', when: { riskLevelAtLeast: 'unknown' } },
  { id: 'default-partial-data', action: 'warn', when: { status: 'partial' } },
  { id: 'default-sources-disagree', action: 'warn', when: { checkDisagrees: true } },
]);

const ALL_KEYS = ['action', 'format', ...new Set(Object.values(GUARD_ACTIONS).flatMap(({ keys }) => keys))];

function split(input) {
  ensureKeys(input, ALL_KEYS);
  const entry = GUARD_ACTIONS[input.action];
  if (!entry) throw invalid(`action must be one of ${Object.keys(GUARD_ACTIONS).join(', ')}.`);
  const extra = Object.keys(input).find((key) => !['action', 'format', ...entry.keys].includes(key));
  if (extra) throw invalid(`${extra} does not apply to action ${input.action}.`);
  const { action, ...args } = input;
  return { action, entry, args };
}

const ADDRESS = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };

export const GUARD = {
  id: GUARD_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Agent Guard',
  description: 'One call before an agent acts on Solana. Send the transaction to sign, the transfer to make, or the swap to place; TracePier runs Transaction Preflight, Transfer Preflight, or Pre-trade Check and returns allow, review, or deny, with reasons, the full evidence, and a signed receipt. Default rules deny high risk and send unknown, elevated, partial, or disputed results to review. Your workspace policy can add stricter rules.',
  tags: ['playbook', 'solana', 'guard', 'agent', 'allow', 'deny', 'policy', 'before you sign', 'preflight', 'transaction', 'transfer', 'swap', 'safety', 'should my agent'],
  provider: 'tracepier',
  sourceProviders: ['solana', 'jupiter', 'coingecko', 'raydium'],
  requiredSourceProviders: ['solana'],
  sourceSelection: true,
  maxProviderCalls: Math.max(...Object.values(GUARD_ACTIONS).map(({ delegate }) => delegate.maxProviderCalls)),
  endpoint: 'POST /v1/guard',
  required: ['action'],
  input: {
    action: 'sign, transfer, or swap',
    transaction: 'sign: base64 serialized transaction',
    recipient: 'transfer: destination address', tokenAddress: 'transfer: mint (omit for SOL)', amount: 'transfer: token units; swap: raw input amount string', sender: 'transfer: your wallet (optional)',
    inputMint: 'swap: mint you pay with', outputMint: 'swap: mint you receive', slippageBps: 'swap: integer (default 50)',
    format: 'compact (default) or full',
  },
  examples: [
    { action: 'transfer', recipient: 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ', tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: 25 },
    { action: 'swap', inputMint: 'So11111111111111111111111111111111111111112', outputMint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', amount: '100000000' },
  ],
  inputSchema: {
    type: 'object',
    properties: { action: { type: 'string', enum: Object.keys(GUARD_ACTIONS) }, format: FORMAT_SCHEMA },
    required: ['action'],
    oneOf: [
      { properties: { action: { const: 'sign' }, transaction: TX_PREFLIGHT.inputSchema.properties.transaction, format: FORMAT_SCHEMA }, required: ['action', 'transaction'], additionalProperties: false },
      {
        properties: { action: { const: 'transfer' }, recipient: ADDRESS, tokenAddress: ADDRESS, amount: { type: 'number', exclusiveMinimum: 0 }, sender: ADDRESS, format: FORMAT_SCHEMA },
        required: ['action', 'recipient'], additionalProperties: false,
      },
      {
        properties: { action: { const: 'swap' }, inputMint: ADDRESS, outputMint: ADDRESS, amount: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' }, slippageBps: { type: 'integer', minimum: 0, maximum: 10_000 }, format: FORMAT_SCHEMA },
        required: ['action', 'inputMint', 'outputMint', 'amount'], additionalProperties: false,
      },
    ],
  },
  composes: [TX_PREFLIGHT.id, TRANSFER_PREFLIGHT.id, PRE_TRADE.id],
  estimateProviderCalls(input = {}) {
    return GUARD_ACTIONS[input.action]?.delegate.maxProviderCalls ?? GUARD.maxProviderCalls;
  },
  providerRequirements(input = {}) {
    const entry = GUARD_ACTIONS[input.action];
    return entry?.delegate.providerRequirements?.(input) ?? { mode: 'all', providers: ['solana'] };
  },
  prepare(input) {
    const { action, entry, args } = split(input ?? {});
    const run = entry.delegate.prepare(args);
    const { delegate } = entry;
    return async (client) => {
      const inner = await run(client);
      return {
        ...inner,
        data: {
          ...inner.data,
          playbook: { id: GUARD_ID, name: GUARD.name, version: GUARD.playbookVersion, contract: PLAYBOOK_CONTRACT_VERSION, revision: PLAYBOOK_CONTRACT_REVISION },
          guard: { action, delegate: { id: delegate.id, name: delegate.name, version: delegate.playbookVersion } },
        },
      };
    };
  },
};
