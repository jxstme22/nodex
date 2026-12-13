import { z as defaultZod } from 'zod';
import { TracePierClient } from './index.mjs';

// Solana Agent Kit v2 plugin: agent.use(createTracePierPlugin({ apiKey })).
// Adds TRACEPIER_GUARD, TRACEPIER_TOKEN_SAFETY, and TRACEPIER_WALLET_HEALTH actions and matching agent.methods.
// To guard every signature, wrap the wallet instead: new SolanaAgentKit(guardWallet(wallet, { client }), rpc, config).
// The kit's LangChain adapter checks schemas with its own zod. If your project has more than one zod copy,
// pass that one: createTracePierPlugin({ apiKey, zod }).

function walletAddress(agent) {
  return agent?.wallet?.publicKey?.toBase58?.() ?? null;
}

export function createTracePierPlugin({ zod: z = defaultZod, client: fixedClient, ...options } = {}) {
  const client = fixedClient ?? new TracePierClient(options);
  const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  const methods = {
    tracepierGuard: (agent, input) => client.guard(input.action === 'transfer' && !input.sender && walletAddress(agent) ? { ...input, sender: walletAddress(agent) } : input),
    tracepierTokenSafety: (_agent, tokenAddress) => client.run('pb.solana.token_safety', { tokenAddress }),
    tracepierWalletHealth: (agent, walletAddressInput) => client.run('pb.solana.wallet_health', { walletAddress: walletAddressInput ?? walletAddress(agent) }),
  };
  const summary = (run) => ({ runId: run.id, riskLevel: run.result?.data?.riskLevel ?? null, summary: run.result?.data?.summary ?? null, signals: run.result?.data?.signals ?? [], attestation: run.attestation ?? null });

  const actions = [
    {
      name: 'TRACEPIER_GUARD',
      similes: ['check transaction before signing', 'is this transaction safe', 'preflight transfer', 'check this swap', 'should I sign this'],
      description: 'Before signing a Solana transaction, sending SOL or a token, or placing a swap, ask TracePier Agent Guard. Returns verdict allow, review, or deny with reasons and a signed receipt. Do not proceed on review or deny without the user.',
      examples: [[{
        input: { action: 'transfer', recipient: 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ', tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: 25 },
        output: { status: 'success', verdict: 'allow', reasons: ['No rule matched. Every signal is ok or informational.'] },
        explanation: 'Check a 25 USDC transfer before sending it.',
      }]],
      schema: z.object({
        action: z.enum(['sign', 'transfer', 'swap']),
        transaction: z.string().optional().describe('sign: base64 serialized transaction'),
        recipient: address.optional(), tokenAddress: address.optional(), amount: z.union([z.number(), z.string()]).optional(), sender: address.optional(),
        inputMint: address.optional(), outputMint: address.optional(), slippageBps: z.number().int().optional(),
      }),
      handler: async (agent, input) => {
        try {
          const { decision, run } = await methods.tracepierGuard(agent, Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)));
          return { status: 'success', verdict: decision.verdict, reasons: decision.reasons, runId: run.id, attestation: run.attestation ?? null };
        } catch (error) {
          return { status: 'error', message: error.message, code: error.code ?? null };
        }
      },
    },
    {
      name: 'TRACEPIER_TOKEN_SAFETY',
      similes: ['is this token safe', 'rug check', 'check token authorities', 'token safety'],
      description: 'Check whether a Solana token is safe to touch: mint and freeze authority, Token-2022 traps, honeypot flag, holder concentration, liquidity, LP locks, and Jupiter verification, cross-checked across sources.',
      examples: [[{ input: { tokenAddress: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' }, output: { status: 'success', riskLevel: 'low' }, explanation: 'Check BONK before buying.' }]],
      schema: z.object({ tokenAddress: address }),
      handler: async (agent, input) => {
        try {
          return { status: 'success', ...summary(await methods.tracepierTokenSafety(agent, input.tokenAddress)) };
        } catch (error) {
          return { status: 'error', message: error.message, code: error.code ?? null };
        }
      },
    },
    {
      name: 'TRACEPIER_WALLET_HEALTH',
      similes: ['check my wallet', 'wallet approvals', 'revoke approvals', 'is my wallet safe'],
      description: 'Check a Solana wallet for open token approvals, frozen accounts, accounts another address can close, SOL left for fees, and reclaimable rent. Defaults to the agent wallet.',
      examples: [[{ input: {}, output: { status: 'success', riskLevel: 'low' }, explanation: 'Check the agent wallet.' }]],
      schema: z.object({ walletAddress: address.optional() }),
      handler: async (agent, input) => {
        try {
          return { status: 'success', ...summary(await methods.tracepierWalletHealth(agent, input.walletAddress)) };
        } catch (error) {
          return { status: 'error', message: error.message, code: error.code ?? null };
        }
      },
    },
  ];

  return {
    name: 'tracepier',
    methods: { ...methods },
    actions,
    // Binds the agent, so agent.methods.tracepierGuard(input) and the kit's agent-first style
    // agent.methods.tracepierGuard(agent, input) both work.
    initialize(agent) {
      for (const [name, method] of Object.entries(methods)) {
        this.methods[name] = (...args) => method(agent, ...(args[0] === agent ? args.slice(1) : args));
      }
    },
  };
}

export default createTracePierPlugin;
