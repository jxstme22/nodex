# tracepier-guard

Ask [TracePier](https://tracepier.fun) before your Solana agent signs, sends, or swaps. Agent Guard returns `allow`, `review`, or `deny` with plain-language reasons, and every check comes with a receipt signed by TracePier (Ed25519) that anyone can verify later.

- **sign**: decodes and simulates the transaction, then flags failures, balance changes, token approvals, ownership changes (drainer patterns), unknown programs, and fees.
- **transfer**: checks the recipient (a wallet or a program account, a token account sent by mistake, on-curve status, token-account state) and the token before you send.
- **swap**: checks the Jupiter route and runs Token Safety on the token you receive.

Agent Guard is free during the Playbooks beta. The fixed price for your workspace profile is shown in the [Agent Guard guide](https://tracepier.fun/playbooks/pb.solana.guard/SKILL.md). A check that cannot complete returns `review` without a charge. Your workspace policy (`/v1/policy`) is applied on top of the default rules and can only make the verdict stricter.

Requires Node.js 20+ (or any runtime with `fetch` and Web Crypto) and a TracePier API key (`cnk_...`).

```sh
npm install tracepier-guard
```

## Guard every signature

Wrap the wallet once. Every `signTransaction`, `signAllTransactions`, `sendTransaction`, and `signAndSendTransaction` call goes through Agent Guard first. `deny` always throws `TracePierGuardError`. `review` throws by default.

```js
import { TracePierClient, guardWallet, TracePierGuardError } from 'tracepier-guard';

const client = new TracePierClient({ apiKey: process.env.TRACEPIER_API_KEY });
const wallet = guardWallet(agentWallet, {
  client,
  onReview: 'block',                         // 'block' (default), 'allow', or async (decision, run) => boolean
  onDecision: (decision, run) => console.log(decision.verdict, run.id),
});

try {
  await wallet.signTransaction(transaction);  // legacy or versioned web3.js transaction, bytes, or base64
} catch (error) {
  if (error instanceof TracePierGuardError) console.log(error.verdict, error.decision.reasons);
}
```

Each check uses a fresh idempotency key. Polls reuse that key until the run finishes. When retrying a standalone check, pass its original `idempotencyKey` explicitly.

The wallet wrapper requires a live completed receipt for the exact transaction and verifies that receipt before allowing signing. If the receipt is more than 30 seconds old or the transaction changes during review, start a new check. Use a trusted HTTPS gateway. For a local HTTP gateway, set `allowInsecureLoopback: true` on the client and use `localhost`, `127.0.0.1`, or `::1`.

## Check one action

```js
const { decision, run } = await client.guardTransfer({ recipient, tokenAddress: USDC, amount: 25 });
const swap = await client.guardSwap({ inputMint: SOL, outputMint: BONK, amount: '1000000000', slippageBps: 50 });
const sign = await client.guardTransaction(transaction);

decision.verdict;   // 'allow' | 'review' | 'deny'
decision.reasons;   // why, in plain language
run.attestation;    // signed receipt
```

Verify a receipt, and confirm the result you hold is the signed one:

```js
await client.verifyReceipt(run.attestation, run.result); // { valid: true, resultMatches: true }
```

Run any other priced tool or Playbook (quote, then run):

```js
const run = await client.run('pb.solana.token_safety', { tokenAddress });
```

## Solana Agent Kit

```js
import { SolanaAgentKit } from 'solana-agent-kit';
import { TracePierClient, guardWallet } from 'tracepier-guard';
import { createTracePierPlugin } from 'tracepier-guard/solana-agent-kit';

const client = new TracePierClient({ apiKey: process.env.TRACEPIER_API_KEY });
const agent = new SolanaAgentKit(guardWallet(wallet, { client }), rpcUrl, config)
  .use(createTracePierPlugin({ client }));

await agent.methods.tracepierGuard({ action: 'transfer', recipient, amount: 1 });
```

The plugin adds three actions for LLM tool use: `TRACEPIER_GUARD`, `TRACEPIER_TOKEN_SAFETY`, and `TRACEPIER_WALLET_HEALTH`. Transfers and wallet checks default to the agent wallet. If your project has more than one copy of zod, pass the one Solana Agent Kit uses, `createTracePierPlugin({ client, zod })`, so its LangChain adapter accepts the schemas.

## elizaOS

```js
import { tracepierGuardPlugin } from 'tracepier-guard/elizaos';

export const character = { name: 'Trader', plugins: [tracepierGuardPlugin], settings: { secrets: { TRACEPIER_API_KEY: '...' } } };
```

The `TRACEPIER_GUARD` action reads `TRACEPIER_API_KEY` (and optionally `TRACEPIER_BASE_URL`) from the agent settings. It returns the verdict in `values.tracepierVerdict`; a failed check reports `review`, never `allow`.

## MCP and REST

Agents that use MCP can call the `guard_action` tool on `https://tracepier.fun/mcp`. Over REST, send `POST /v1/guard` with `Authorization: Bearer cnk_...` and an `Idempotency-Key` header. The [Agent Guard guide](https://tracepier.fun/playbooks/pb.solana.guard/SKILL.md) has the request and response formats.

Signals describe on-chain and market data at the time of the check. They are not investment advice or a guarantee of safety.
