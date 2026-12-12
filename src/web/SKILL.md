---
name: nodex
description: Get one cross-checked answer about Solana tokens, trades, transactions, wallets, and markets from NodeX Playbooks. Each Playbook reads two or more live sources (CoinGecko, Solana RPC, Jupiter, Raydium), shows where they agree, grades the risk, and returns a signed receipt, drawn as a card in chat apps that support MCP Apps. Ask Agent Guard for allow, review, or deny before signing, sending, or swapping.
---

# NodeX Playbooks

NodeX answers questions with Playbooks. Ask one question, run one Playbook, get one answer: a summary, graded `signals`, cross-source `checks`, a `riskLevel`, and a signed receipt. Live Playbook runs are free during the beta. Each run is still quoted first and signed after.

| Group | Playbooks |
| --- | --- |
| Check a token | `pb.solana.token_safety`, `pb.solana.token_safety_batch`, `pb.solana.launch_triage` |
| Before a trade | `pb.solana.pre_trade_check`, `pb.solana.price_sanity`, `pb.solana.exit_check` |
| Before it signs | `pb.solana.guard` (Agent Guard), `pb.solana.tx_preflight`, `pb.solana.transfer_preflight` |
| Read the market | `pb.solana.market_outlook`, `pb.solana.pool_move_explain`, `pb.solana.peg_health` |
| Wallets and yield | `pb.solana.wallet_health`, `pb.solana.lst_health`, `pb.solana.yield_check` |

Use the Playbooks catalog to choose a check. If a tool returns `TOOL_NOT_OFFERED` (HTTP 410), use the Playbook named in the error.

## Connect

1. Sign in to the NodeX dashboard and create a key under **API keys**. Save it when it appears. [NodeX dashboard](https://nodex.wrektz.fun/dashboard)
2. Choose your client under **Get started**, or configure a Streamable HTTP MCP client with `https://nodex.wrektz.fun/mcp`. The client must support an `Authorization: Bearer <key>` header. Without a key, a client can list and search the Playbooks but not run them. A client that supports MCP sign-in can connect to `https://nodex.wrektz.fun/mcp/oauth` instead of using a pasted key.
3. Put the key in the client's private credential settings or in the runtime environment as `CRYPTONODE_API_KEY`. Keep it out of chats, source files, tool inputs, and command output. Send the bearer header only to the trusted NodeX origin. Keep redirects disabled on authenticated requests.
4. Send `GET /v1/me` to see what the key is (secret or agent, live or test). It spends nothing.

### Key types

- **Secret keys** have full access to the workspace.
- **Agent keys** can run Playbooks and Agent Guard and read their own runs. They cannot change settings.
- **Test keys** (secret or agent) run everything free against a recorded sandbox and never reach live providers. `GET /v1/sandbox` or `get_test_world` lists the tokens, wallets, and a ready-made example for every Playbook. Use a test key to try a flow first.

A request outside the key's scopes fails with `INSUFFICIENT_SCOPE` or `SECRET_KEY_REQUIRED`. `KEY_PAUSED` or `WORKSPACE_PAUSED` means a person paused the key or the whole workspace: stop and tell the user. Do not retry.

### The user's CoinGecko key

On NodeX's hosted service, live runs use NodeX's own CoinGecko access: the user does not need a key. Some servers instead run CoinGecko Playbooks on the user's own key. There, a catalog entry carries `requiresWorkspaceKey: ["coingecko"]`. Without the user's key, a live quote there fails with `COINGECKO_KEY_REQUIRED` (HTTP 409).

- On such a server, ask the user to add their key in the dashboard under **Settings**, in the **Your CoinGecko key** card. Demo and paid keys work. Some Playbooks need a paid CoinGecko plan.
- Never ask the user to paste a provider key into the chat, and never send one to NodeX yourself. API keys cannot read or change it.
- A quote made with the key says so in `quote.plan.providerKeys` (`{"coingecko":"workspace"}`). If the key is added or removed before the run, the run fails with `QUOTE_PLAN_CHANGED` at no charge: quote again.
- Test keys never need it: they run Playbooks free on recorded data.

## Run a Playbook

1. Pick the Playbook that answers the question. `list_playbooks` lists all of them with input schemas and prices. `discover_tools` with a plain `query` such as "is this token safe" returns the best matches in `playbooks`.
2. Call `run_playbook` with `playbookId` and the `arguments` object. NodeX quotes it, runs it at the quoted price, and returns `run`. If the user set a spending ceiling, pass it as `maxCostMicros`. To retry a lost response, pass the same `idempotencyKey` and `arguments`: the retry returns the first run without another charge.
3. Report the `riskLevel` with the critical and warning signals behind it, and mention any check with `agree: false`. Cite the sources in `coverage`, and name the missing ones on a `partial` result.

**Show a Playbook card by default.** Use the NodeX card when your client renders MCP Apps. Otherwise use your client's own inline widget tool with the returned result, or give a brief summary with the private receipt link when chat only supports text. This applies to all 15 Playbooks, including Agent Guard. Market Outlook should include an interactive candlestick chart whenever `run.result.data.summary.chart.candles` is available. [Rendering guide](https://nodex.wrektz.fun/PLAYBOOK-CARDS.md)

To show the price before running, call `quote_tool` with `toolId` and `arguments`, then `run_quoted_tool` with `quoteId`, the same `arguments`, and a fresh `idempotencyKey`. A quote is valid for five minutes. Amounts are in USD micros: one US dollar is 1,000,000 micros.

The default answer is the compact Playbook result. A Playbook describes data, not a recommendation to buy or sell.

- `pb.solana.token_safety`: is this Solana token safe to touch? Authorities, Token-2022 traps, honeypot flag, holder concentration, liquidity, pool age, LP locks on Raydium and Meteora DAMM v2, and Jupiter verification and Organic Score.
- `pb.solana.token_safety_batch`: the same core checks for up to 10 tokens in one run, with a risk level per token.
- `pb.solana.tx_preflight`: before signing a transaction you did not build, simulate it and report what each signer sends and receives, token approvals and ownership changes (drainer patterns), unknown programs, and fees.
- `pb.solana.transfer_preflight`: before sending SOL or a token, is the recipient a real wallet, does it need a token account, does a new account meet the rent minimum, and can the token be frozen, paused, or taxed?
- `pb.solana.exit_check`: can you sell this token at your size, at what cost, and is anything able to block the sale?
- `pb.solana.wallet_health`: open token approvals, frozen accounts, accounts another address can close, SOL left for fees, reclaimable rent, and unpriced spam tokens.
- `pb.solana.lst_health`: is a liquid staking token (JitoSOL, bSOL, jupSOL, or any SPL stake pool) worth the stake behind it, and can it be swapped back to SOL?
- `pb.solana.pre_trade_check`: before a swap, a live Jupiter route valued against reference prices plus a safety check of the token received.
- `pb.solana.launch_triage`: a shortlist of new Solana pools ranked by risk level, then activity.
- `pb.solana.market_outlook`: what is the outlook for the asset the user names? Pass its exact CoinGecko ID (such as `bitcoin`, `ethereum`, or `dogecoin`) as `coinId`, or pass a Solana mint as `tokenAddress`. Confirm the asset when multiple coins share a ticker. Pass `timeframe` when requested: `15m` (Solana), `1h`, `4h`, or `1d`. Omit it for the default 4-hour and daily view. For JUP on 15 minutes, use `{"coinId":"jupiter-exchange-solana","timeframe":"15m"}`. Report the trend, key price levels, and any trade setup with its confirmation, invalidation, and expiry.
- `pb.solana.price_sanity`: can this price be trusted right now? Jupiter and CoinGecko listed prices against a live buy and sell at your size, with price age and liquidity.
- `pb.solana.peg_health`: is a USD stablecoin holding its peg, and can a position be exited at size?
- `pb.solana.yield_check`: is a Jupiter Lend yield real, how much can be withdrawn now, how it compares with Kamino Lend, and who can upgrade the lending program?
- `pb.solana.pool_move_explain`: why did a pool move? Price change, buy and sell flow, the largest trade, and liquidity added or removed, with on-chain confirmation.
- `pb.solana.guard`: Agent Guard, described below. Call it with `guard_action`, not `run_playbook`.

Each Playbook also has its own installable skill at `/playbooks/{id}/SKILL.md`, and `GET /v1/playbooks` returns the output JSON Schema.

## Investigate new Solana tokens at a sale size

For “Which new tokens hold up if I sell $1,000?” use this workflow. [Try the recorded case](https://nodex.wrektz.fun/investigate). Describe the amount as hypothetical. Keep the live fee cap at zero on every call. Use fresh idempotency keys per distinct call and a 60-second overall deadline.

1. Run `pb.solana.launch_triage` with `maxAgeHours: 48`, `minLiquidityUsd: 25000`, and `limit: 3` unless the user supplies different filters. Keep the limit at three. Report the sample size and the individual grades. The group grade reflects the best candidate.
2. Pick at most two distinct low-risk base token addresses. For each, run `pb.solana.exit_check` with `tokenAddress`, `sizeUsd` and `exitTo: "USDC"` and `pb.solana.token_safety` with the same address. Name the listed reference from the price check, Jupiter when priced and otherwise CoinGecko. Show the timestamp, quoted proceeds and gap. A quote is an estimate.
3. For the first organic activity warning or suspicious flag, run one `pb.solana.pool_move_explain` with the pool address and `lookbackHours: 1`. State the sample limits. Transaction finality alone cannot prove genuine activity.
4. Exclude critical flags. Hold warnings, unknown essential fields, partial coverage and disagreements for review. A gap of 3% or a size penalty of 2% warrants review. Name what is missing and distinguish an unquoted sale from a confirmed missing route. Report zero matches if appropriate. Reference the run and field behind each number. Never execute a trade.
5. If asked about one tenth, quote both the original and smaller token quantities using `amount` instead of `sizeUsd`. Keep the token warning in view. Offer a single safety recheck through the [browser](https://nodex.wrektz.fun/investigate?live=1). Schedule only with explicit consent.

## Before acting: Agent Guard

Before you sign a Solana transaction, send SOL or a token, or place a swap, ask Agent Guard (`pb.solana.guard`). It is one call with no separate quote. NodeX runs Transaction Preflight, Transfer Preflight, or Pre-trade Check and returns a `decision`. NodeX only checks: it never signs, sends, or swaps, and what happens next is up to you and your user.

- `allow`: go ahead.
- `review`: stop. Show the user `decision.reasons` and continue only if they agree.
- `deny`: do not sign, send, or swap. Tell the user why.

Over MCP, call `guard_action` with `action` (`sign`, `transfer`, or `swap`), that action's fields, `maxCostMicros`, and an `idempotencyKey`. Over REST, send `POST /v1/guard` with an `Idempotency-Key` header. Reusing the key returns the first receipt without another charge. A check that cannot complete returns `review` and is not charged, so never treat a failed check as `allow`. The workspace policy can make a verdict stricter, never looser. The guide at `/playbooks/pb.solana.guard/SKILL.md` lists the fields for each action.

<!-- agent-controls -->

## Signed receipts

Every run includes `attestation`, an Ed25519 signature over the run ID, Playbook, status, charge, input hash, and result hash. Keys are published at `/.well-known/nodex-attestation.json`. `POST /v1/attestations/verify` checks one. Read a past run with `get_run_receipt` (`GET /v1/runs/{runId}`).

## Use REST

Set `CRYPTONODE_GATEWAY_URL` to the trusted origin with no trailing slash. For hosted NodeX, use `https://nodex.wrektz.fun`. Use loopback HTTP only for a local development gateway. Set `CRYPTONODE_API_KEY` privately in the terminal environment.

The Playbook list is public: `GET /v1/tools`, or `POST /v1/discover` with a JSON body such as `{"query":"is this token safe"}`. Run a Playbook in one call with `POST /v1/playbooks/run`. Generate a fresh `NODEX_IDEMPOTENCY_KEY`, such as a UUID, and keep it for retries.

```sh
curl --fail-with-body --silent --show-error \
  "${CRYPTONODE_GATEWAY_URL:?Set the trusted gateway origin}/v1/playbooks/run" \
  -H "Authorization: Bearer ${CRYPTONODE_API_KEY:?Set the API key privately}" \
  -H "Idempotency-Key: ${NODEX_IDEMPOTENCY_KEY:?Set and save a fresh key for this run}" \
  -H 'Content-Type: application/json' \
  --data '{"playbookId":"pb.solana.token_safety","arguments":{"tokenAddress":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"}}'
```

HTTP 202 means the run is still in progress: read it with `GET /v1/runs/{runId}`. `POST /v1/quotes` and `POST /v1/runs` split the same call into a quote and a run.

Every response has an `X-Request-Id` header. Send your own `X-Request-Id` (up to 64 letters, digits, `.`, `_`, or `-`) to trace a call, and quote it when reporting a problem.

`COINGECKO_KEY_REQUIRED` means the user needs to add their CoinGecko key under **Settings**. `TOOL_NOT_OFFERED` means the ID is not a Playbook: use the one the error names. `NOT_A_PLAYBOOK` means `run_playbook` got an ID that is not a Playbook. If sources are unavailable, show the affected sources before running again.
