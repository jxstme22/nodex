---
name: tracepier
description: Use TracePier to find new Solana pools, go trenching, spot rising volume, investigate token launches, test a sale, explain a market move, check wallets and review transactions. Each Playbook combines live sources, checks the evidence and returns a signed receipt. Ask Agent Guard before signing, sending or swapping.
---

# TracePier Playbooks

TracePier answers questions with Playbooks. Ask one question, run one Playbook, get one answer: a summary, graded `signals`, cross-source `checks`, a `riskLevel`, and a signed receipt. Live Playbook runs are free during the beta. Each run is still quoted first and signed after.

| Group | Playbooks |
| --- | --- |
<!-- beta-desks -->| Trenching | `pb.solana.check_call`, `pb.solana.second_wave`, `pb.solana.still_in`, `pb.solana.price_exit`, `pb.solana.replay_trade` |
| Meteora LP | `pb.solana.fee_pools`, `pb.solana.compare_ranges`, `pb.solana.lp_session`, `pb.solana.reset_or_wait`, `pb.solana.fees_vs_hold` |
| Follow a wallet | `pb.solana.keep_up`, `pb.solana.trade_or_lp`, `pb.solana.what_changed` |
<!-- end-beta-desks -->| Check a token | `pb.solana.token_safety`, `pb.solana.token_safety_batch`, `pb.solana.launch_triage` |
| Before a trade | `pb.solana.pre_trade_check`, `pb.solana.price_sanity`, `pb.solana.exit_check` |
| Before it signs | `pb.solana.guard` (Agent Guard), `pb.solana.tx_preflight`, `pb.solana.transfer_preflight` |
| Read the market | `pb.solana.market_outlook`, `pb.solana.pool_move_explain`, `pb.solana.peg_health` |
| Wallets and yield | `pb.solana.wallet_health`, `pb.solana.lst_health`, `pb.solana.yield_check` |

Use the Playbooks catalog to choose a check. If a tool returns `TOOL_NOT_OFFERED` (HTTP 410), use the Playbook named in the error.

<!-- beta-desks -->## Follow the question

Use IDs from the server's catalog. Keep the mint, wallet, pool, quantity and time from the user's question across follow-ups. Ask for missing details when an answer depends on them. Read the input schema before running.

Open **Trenching Terminal** with Launch Triage or Find a Second Wave. Open **Meteora LP Workbench** with Find Fee-Paying Pools, Compare Ranges or Trade, LP or Pass? In clients that support tool calls from a card, the user can select a result and start another free check. Otherwise the card offers a question to copy. Never rerun a check just to display a card.

- **Check a tip.** Start with `check_call` using a mint, Pump.fun coin link or short name as `query`. A name alone needs confirmation. Never pick a mint by popularity. Supply `seenAt` in UTC when known. Use `second_wave` to look for renewed buying. State sample size, missed records and exclusions.
- **Check a position.** Use `still_in` for balances, `price_exit` for a sale at the user's size, or `replay_trade` for actual wallet flows. The exit requires a string `amountRaw` in the token's smallest units. Verify decimals before converting. Each quoted size is a separate alternative. A missing quote is inconclusive.
- **Find liquidity.** Start with `fee_pools`. Carry the selected classic Meteora SOL `poolAddress` and SOL budget into `compare_ranges` or `trade_or_lp`. For `reset_or_wait`, distinguish a verified position from a hypothetical range. Keep price moves and costs visible. Do not promise income or rank scenarios as forecasts.
- **Review a wallet.** Pass `wallet` and, if known, `position` to `lp_session`. Reuse the same inputs for `fees_vs_hold`. Only compare when `summary.comparison.comparable` is true. For `keep_up`, use `walletAddress` and the selected `mode` with the user's delay. Open exposure alone does not establish a fill.
- **Repeat the check.** Use `what_changed` with the full target ID and the same arguments, omitting nested `format`. Requires history access. The first matching observation sets a baseline. A lost data source is a coverage change, not proof of an exit.

All research is read-only. Do not treat a missing feature, unknown holder or incomplete history as zero. Never ask for a private key or send a trade.

## Agent skills and wallet comparisons

If the connected server offers MCP Skills, use `skills/list` to choose a guide, `skills/get` to inspect it and `resources/read` for its exact URI. Check the listed digest. The six guides cover trenching, Meteora pools, wallet history, markets, risk and portfolios.

If your client supports MCP Tasks and lists `investigate_wallets`, use it to compare one to five distinct public Solana wallets. Choose `mode` of `lp` with an optional `poolAddress`, or `trader` with a required `tokenAddress` other than wrapped SOL. Supply `wallets`, the requested `delaySeconds` (default 60), `maxCostMicros: 0`, the original `expectedMode` and a fresh `idempotencyKey`. Each wallet uses two checks and samples at most eight recent transaction references. Retry the exact question with the same key only if the start reply was lost.

Keep the task ID. Poll `tasks/get` using the same credential and the returned polling interval. On completion inspect `result.isError` and read `result.structuredContent.report`. Show evidence gaps and the receipt IDs for each wallet. Use `tasks/cancel` to stop further checks. If Tasks are unavailable, use the individual wallet Playbooks above.

## Follow a pool

If the server and client support MCP Events, use `events/list` to discover the available feeds. Seed `pool.liquidity_drop` with a signed Pool Move Explainer receipt. Keep the same pool address and inputs for later checks. Leave the cutoff unset to keep the report current. The feed compares CoinGecko's reported USD liquidity for the same pool and pair across successive checks. Its default threshold is a 20% drop. To choose another threshold, pass `thresholdBps` in the arguments to `events/poll` with the receipt ID. For example, `10` means 0.10%. Use the same threshold for every poll with that cursor. Price changes can affect this measure.

Seed `pool.new_launch` with a signed Launch Triage receipt to follow newly created pools returned by those filters. Use `events/poll` with the seed receipt ID and save the returned cursor. Polling reads existing reports. Use an authorized watch or repeat the check to produce fresh data.

<!-- end-beta-desks -->## Connect

1. Sign in to the TracePier dashboard and create a key under **API keys**. Save it when it appears. [TracePier dashboard](https://tracepier.fun/dashboard)
2. Choose your client under **Get started**, or configure a Streamable HTTP MCP client with `https://tracepier.fun/mcp`. The client must support an `Authorization: Bearer <key>` header. Without a key, a client can list and search the Playbooks but not run them. A client that supports MCP sign-in can connect to `https://tracepier.fun/mcp/oauth` instead of using a pasted key.
3. Put the key in the client's private credential settings or in the runtime environment as `TRACEPIER_API_KEY`. Keep it out of chats, source files, tool inputs, and command output. Send the bearer header only to the trusted TracePier origin. Keep redirects disabled on authenticated requests.
4. Send `GET /v1/me` to confirm your key type and scopes. This check is free.

### Key types

- **Secret keys** have full access to the workspace.
- **Agent keys** can run Playbooks and Agent Guard and read their own runs. They cannot change settings.
Both key types run on live data. Create a key in your dashboard before running Playbooks.

A request outside the key's scopes fails with `INSUFFICIENT_SCOPE` or `SECRET_KEY_REQUIRED`. `KEY_PAUSED` or `WORKSPACE_PAUSED` means a person paused the key or the whole workspace: stop and tell the user. Do not retry.

### The user's CoinGecko key

On TracePier's hosted service, live runs use TracePier's own CoinGecko access: the user does not need a key. Some servers instead run CoinGecko Playbooks on the user's own key. There, a catalog entry carries `requiresWorkspaceKey: ["coingecko"]`. Without the user's key, a live quote there fails with `COINGECKO_KEY_REQUIRED` (HTTP 409).

- On such a server, ask the user to add their key in the dashboard under **Settings**, in the **Your CoinGecko key** card. Demo and paid keys work. Some Playbooks need a paid CoinGecko plan.
- Never ask the user to paste a provider key into the chat, and never send one to TracePier yourself. API keys cannot read or change it.
- A quote made with the key says so in `quote.plan.providerKeys` (`{"coingecko":"workspace"}`). If the key is added or removed before the run, the run fails with `QUOTE_PLAN_CHANGED` at no charge: quote again.

## Run a Playbook

1. Pick the Playbook that answers the question. `list_playbooks` lists all of them with input schemas and prices. `discover_tools` with a plain `query` such as "is this token safe" returns the best matches in `playbooks`.
2. Call `run_playbook` with `playbookId` and the `arguments` object. TracePier quotes it, runs it at the quoted price, and returns `run`. If the user set a spending ceiling, pass it as `maxCostMicros`. To retry a lost response, pass the same `idempotencyKey` and `arguments`: the retry returns the first run without another charge.
3. Report the `riskLevel` with the critical and warning signals behind it, and mention any check with `agree: false`. Cite the sources in `coverage`, and name the missing ones on a `partial` result.

**Show a Playbook card by default.** Use the TracePier card when your client renders MCP Apps. Otherwise use your client's own inline widget tool with the returned result, or give a brief summary with the private receipt link when chat only supports text. This applies to all available Playbooks, including Agent Guard. Market Outlook should include an interactive candlestick chart whenever `run.result.data.summary.chart.candles` is available. [Rendering guide](https://tracepier.fun/PLAYBOOK-CARDS.md)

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
- `pb.solana.launch_triage`: find new Solana pools. Default ranking favors lower risk. Use a discovery focus for trading activity, liquidity or age.
- `pb.solana.market_outlook`: what is the outlook for the asset the user names? Pass its exact CoinGecko ID (such as `bitcoin`, `ethereum`, or `dogecoin`) as `coinId`, or pass a Solana mint as `tokenAddress`. Confirm the asset when multiple coins share a ticker. Pass `timeframe` when requested: `15m` (Solana), `1h`, `4h`, or `1d`. Omit it for the default 4-hour and daily view. For JUP on 15 minutes, use `{"coinId":"jupiter-exchange-solana","timeframe":"15m"}`. Report the trend, key price levels, and any trade setup with its confirmation, invalidation, and expiry.
- `pb.solana.price_sanity`: can this price be trusted right now? Jupiter and CoinGecko listed prices against a live buy and sell at your size, with price age and liquidity.
- `pb.solana.peg_health`: is a USD stablecoin holding its peg, and can a position be exited at size?
- `pb.solana.yield_check`: is a Jupiter Lend yield real, how much can be withdrawn now, how it compares with Kamino Lend, and who can upgrade the lending program?
- `pb.solana.pool_move_explain`: why did a pool move? Price change, buy and sell flow, the largest trade, and liquidity added or removed, with on-chain confirmation.
- `pb.solana.guard`: Agent Guard, described below. Call it with `guard_action`, not `run_playbook`.

Each Playbook also has its own installable skill at `/playbooks/{id}/SKILL.md`, and `GET /v1/playbooks` returns the output JSON Schema.

## Trenching and pool discovery

When someone asks to find pools or scout new launches, start with one `pb.solana.launch_triage` run. Try “Find Solana pools under six hours old with at least $25,000 in liquidity. Which have the most traders in the last five minutes?” Use `{"maxAgeHours":6,"minLiquidityUsd":25000,"focus":"traders5m","limit":5}`. Honor user filters including `dexId`, `quoteMint` and `minVolume24hUsd`. Use a zero price cap during beta.

- Choose `traders5m` for distinct trading addresses, `volume5m` for traded dollars, `pace` for acceleration, `liquidity` for the largest reported reserves or `newest` for the most recently created pools. The first three use CoinGecko’s five-minute trending page. The other two request the largest or newest pools. Each screen samples at most 20 pools and returns up to five. Keep the sample and timestamp visible.
- Present names, exact pool and base token identities, exchange, age, liquidity, five-minute traded dollars, traders, buys versus buyers, pace and **each pool’s** warnings. One address can trade repeatedly. A person may own several addresses. A new pool can trade an older token. Report unknowns. High activity does not imply safety or returns.
- Pace compares the most recent five minutes with mean five-minute volume over the preceding 55 minutes. Require a full hour of pool age and a positive baseline. A small baseline can exaggerate pace. Keep missing data separate from zero.
- To inspect one selected pool, run Token Safety Check on its base mint, Pool Move Explainer on that pool for the last closed hour, and Exit Check on its base mint for the requested USD size into USDC. Skip Pool Move if the pool opened in the current UTC hour. When the user has no size in mind, clearly label a hypothetical $1,000 sale. At most four runs including discovery. Show the token’s earliest pool seen by Jupiter when available, any organic activity warnings, holder concentration, lock coverage, the trade sample and the quote gap. A sell route can cross other pools. Never substitute a different mint, submit a trade or start background scans.

## Investigate new Solana tokens at a sale size

For “Which new tokens hold up if I sell $1,000?” use this workflow. [Try the recorded case](https://tracepier.fun/investigate). Describe the amount as hypothetical. Keep the live fee cap at zero on every call. Use fresh idempotency keys per distinct call and a 60-second overall deadline.

1. Run `pb.solana.launch_triage` with `maxAgeHours: 48`, `minLiquidityUsd: 25000`, and `limit: 3` unless the user supplies different filters. Keep the limit at three. Report the sample size and the individual grades. The group grade reflects the best candidate.
2. Pick at most two distinct low-risk base token addresses. For each, run `pb.solana.exit_check` with `tokenAddress`, `sizeUsd` and `exitTo: "USDC"` and `pb.solana.token_safety` with the same address. Name the listed reference from the price check, Jupiter when priced and otherwise CoinGecko. Show the timestamp, quoted proceeds and gap. A quote is an estimate.
3. For the first organic activity warning or suspicious flag, run one `pb.solana.pool_move_explain` with the pool address and `lookbackHours: 1`. State the sample limits. Transaction finality alone cannot prove genuine activity.
4. Exclude critical flags. Hold warnings, unknown essential fields, partial coverage and disagreements for review. A gap of 3% or a size penalty of 2% warrants review. Name what is missing and distinguish an unquoted sale from a confirmed missing route. Report zero matches if appropriate. Reference the run and field behind each number. Never execute a trade.
5. If asked about one tenth, quote both the original and smaller token quantities using `amount` instead of `sizeUsd`. Keep the token warning in view. Offer a single safety recheck through the [browser](https://tracepier.fun/investigate?live=1). Schedule only with explicit consent.

## Before acting: Agent Guard

Before you sign a Solana transaction, send SOL or a token, or place a swap, ask Agent Guard (`pb.solana.guard`). It is one call with no separate quote. TracePier runs Transaction Preflight, Transfer Preflight, or Pre-trade Check and returns a `decision`. TracePier only checks: it never signs, sends, or swaps, and what happens next is up to you and your user.

- `allow`: go ahead.
- `review`: stop. Show the user `decision.reasons` and continue only if they agree.
- `deny`: do not sign, send, or swap. Tell the user why.

Over MCP, call `guard_action` with `action` (`sign`, `transfer`, or `swap`), that action's fields, `maxCostMicros`, and an `idempotencyKey`. Over REST, send `POST /v1/guard` with an `Idempotency-Key` header. Reusing the key returns the first receipt without another charge. A check that cannot complete returns `review` and is not charged, so never treat a failed check as `allow`. The workspace policy can make a verdict stricter, never looser. The guide at `/playbooks/pb.solana.guard/SKILL.md` lists the fields for each action.

<!-- agent-controls -->

## Signed receipts

Every run includes `attestation`, an Ed25519 signature over the run ID, Playbook, status, charge, input hash, and result hash. Keys are published at `/.well-known/tracepier-attestation.json`. `POST /v1/attestations/verify` checks one. Read a past run with `get_run_receipt` (`GET /v1/runs/{runId}`).

## Use REST

Set `TRACEPIER_GATEWAY_URL` to the trusted origin with no trailing slash. For hosted TracePier, use `https://tracepier.fun`. Use loopback HTTP only for a local development gateway. Set `TRACEPIER_API_KEY` privately in the terminal environment.

The Playbook list is public: `GET /v1/tools`, or `POST /v1/discover` with a JSON body such as `{"query":"is this token safe"}`. Run a Playbook in one call with `POST /v1/playbooks/run`. Generate a fresh `TRACEPIER_IDEMPOTENCY_KEY`, such as a UUID, and keep it for retries.

```sh
curl --fail-with-body --silent --show-error \
  "${TRACEPIER_GATEWAY_URL:?Set the trusted gateway origin}/v1/playbooks/run" \
  -H "Authorization: Bearer ${TRACEPIER_API_KEY:?Set the API key privately}" \
  -H "Idempotency-Key: ${TRACEPIER_IDEMPOTENCY_KEY:?Set and save a fresh key for this run}" \
  -H 'Content-Type: application/json' \
  --data '{"playbookId":"pb.solana.token_safety","arguments":{"tokenAddress":"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"}}'
```

HTTP 202 means the run is still in progress: read it with `GET /v1/runs/{runId}`. `POST /v1/quotes` and `POST /v1/runs` split the same call into a quote and a run.

Every response has an `X-Request-Id` header. Send your own `X-Request-Id` (up to 64 letters, digits, `.`, `_`, or `-`) to trace a call, and quote it when reporting a problem.

`COINGECKO_KEY_REQUIRED` means the user needs to add their CoinGecko key under **Settings**. `TOOL_NOT_OFFERED` means the ID is not a Playbook: use the one the error names. `NOT_A_PLAYBOOK` means `run_playbook` got an ID that is not a Playbook. If sources are unavailable, show the affected sources before running again.
