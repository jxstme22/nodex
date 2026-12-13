# TracePier as a crypto intelligence layer for AI agents

Product research · 12 December 2026 · [Live product](https://tracepier.fun) · [The 15 Playbooks](https://tracepier.fun/playbooks) · [Flagship investigation](https://tracepier.fun/investigate)

## The decision

**Keep the product broad. Give the demo one hard question. Build for the user's second question.**

A person already has an assistant. Today they may ask it to explain a move, check a token or review a transfer. Tomorrow they need a more specific answer. “I checked this yesterday. What changed, does it affect my position, and which evidence should I look at?” TracePier can carry that context between checks and return an answer the user can inspect inside their preferred assistant.

Start with people who already use an agent to review a short list of Solana holdings before they trade or sign. They have the same question repeatedly, an amount to test, and a clear reason to challenge a bad answer. The second audience is the developer embedding those checks in a wallet, assistant or treasury tool. Test whether they keep the integration because the checks are easier to verify and maintain.

## What the evidence supports

1. **Access is easy to reproduce.** [CoinGecko MCP](https://docs.coingecko.com/ai-integration/mcp-server) already connects agents to market data. [Nansen MCP](https://docs.nansen.ai/mcp/overview) supplies labeled wallet activity and flows. [CoinGecko's case studies](https://www.coingecko.com/en/api/case-studies) show the same data appearing inside search, wallet and analytics products. This supports distribution through existing assistants. It says little about willingness to pay TracePier.
2. **Even the shortlist and safety checks face competition.** [TailScout](https://github.com/CrypJoHub/tailscout) describes discovery and monitored tokens. [SlipSentry](https://github.com/ByKite/slipsentry-mcp) evaluates deterministic rules using the same three primary providers as the demo. [SolSentry](https://github.com/1ArxAI/solsentry) describes simulations and transaction checks. [Nansen Alerts](https://academy.nansen.ai/en/help/articles/6239622-alerts-101) handles notifications. Treat their published features as claims. We have no comparative usage, uptime or accuracy measurements.
3. **A specific decision makes a stronger demonstration.** The [AI Agents judging criteria](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data) reward useful, grounded, independent behavior that a judge can run. The [Builder Kit](https://faint-thicket-5vqq.here.now/) shows how readily others can connect the same data. Show the agent selecting up to two candidates, challenging the initial screen, checking activity selectively and returning an empty list. Let the judge change quantity. Identify the December 12 workflow as the new feature.
4. **Operating costs can end a useful product.** [Step Finance's wind-down announcement](https://stepfinance.medium.com/step-group-changes-342ce7d210b0) cites dashboard and API maintenance costs and inadequate revenue. Measure paid-provider calls per resolved question and per meaningful alert before expanding infrastructure. Keep the beta free. Confirm endpoint rights and replacement access before the complimentary period ends.
5. **The competition includes doing it by hand.** Jupiter, an explorer and a small [spreadsheet with timed triggers](https://developers.google.com/apps-script/guides/triggers/installable) are easy to audit. Time the same user completing the same task both ways. The advantage must be visible in fewer missed warnings, less work or better explanations.

## What we measured here

**Discovery is a constraint.** We wrote 15 ordinary questions, one intended primary Playbook each, and compared the local matcher with the public discovery API. All 15 rankings matched between environments. Ten put the intended answer first and eleven placed it in the first three. “What does the JUP chart look like over 15 minutes?” missed Market Outlook. “Is USDC still worth one dollar?” missed Stablecoin Peg Health. Token freezing and staked SOL backing also fell outside the top three. One question about price fairness put Pre-trade Check third. This small, hand-labeled set measures discovery only. A model with the full catalog could make different choices.

**Position size matters.** The [TOWN replay](https://tracepier.fun/investigate) showed the sell gap falling from 4.50% to 0.80% when the amount was cut to one tenth. A separate warning persisted. The quote changed the answer to one question and left another unresolved.

**Price and sale friction can move independently.** Two live, signed Exit Checks, 65 seconds apart, priced 10,000 JUP into USDC. Listed value gained $0.84. Quoted proceeds gained $0.58. The gap widened by 1.4 basis points. Neither threshold fired. A separate pair with a missing Solana mint read was correctly withheld as incomplete. These are observations from one short test. They do not predict demand or market behavior.

## What to cook next

The following order reflects frequency, consequences, source availability and how much can be verified. The first two are runnable experiments in the repository. The rest are proposals. All use at least two independent sources when promoted to a Playbook.

| Order | Question and outcome | Evidence and stop condition |
| --- | --- | --- |
| 0 · Discovery | “Can my agent find the right check?” Improve wording for charts, dollar pegs, token controls, staking and price fairness. | Evaluate new prompts with tickers, addresses, ambiguous requests and adversarially similar alternatives. Ask for clarification when the asset or intended action is unclear. |
| 1 · Liquidity Exit Watch | “Can I still sell this many tokens?” Compare listed value, full-size proceeds and a small quote. Report a new threshold crossing once. | [CoinGecko prices](https://docs.coingecko.com/reference/onchain-simple-price), Jupiter quotes and Solana mint data. Same mint, token units, output asset, reference and method. Treat outages separately from a missing route. [Liquidity events](https://docs.coingecko.com/reference/pool-liquidity-events-contract-address) cover selected venues. A pool withdrawal alone cannot explain a routing change. |
| 2 · Wallet Exit Review | “Which of my positions deserves a closer look?” Sample the three largest priced token positions and report dollars checked and unchecked. | The prototype composes Wallet Health and Exit Check. Validate [CoinGecko wallet balances](https://docs.coingecko.com/reference/wallet-token-balances) against Solana accounts before broadening coverage. Unknown amounts stay unknown. No claim that all positions could sell together. |
| 3 · Permission Changes | “Who acquired permission to move my tokens since yesterday?” Show new delegates, larger allowances and revoked permissions, ranked by marked value. | Compare [Solana delegate allowances](https://solana.com/docs/tokens/basics/approve-delegate) in two complete account sets. Cross-check decimals and prices with Jupiter and CoinGecko. Do not infer revocation from a missing page. Avoid summing exposures more than once. |
| 4 · Stablecoin Exposure | “If a dollar token slips, how much of my wallet is exposed?” Join priced balances to persistent peg deviations and estimate the affected amount. | Use Stablecoin Peg Health, [CoinGecko pools](https://docs.coingecko.com/reference/top-pools-contract-address), independently quoted pairs and Solana balances. Verify mints, avoid circular pricing and separate bridged assets. Require a repeated observation before alerting. |
| 5 · Market Move Context | “Did this move with its sector or on its own?” Compare returns over matched intervals and investigate an unusual pool move. | [CoinGecko categories and OHLCV](https://docs.coingecko.com/reference/endpoint-overview), Jupiter and sampled onchain settlements. Report the benchmark, window and coverage. Withhold explanations when candles are missing. Correlation cannot identify a cause. |
| 6 · Withdrawal Stress | “Could I withdraw my deposit today?” Match position size against available reserves and distinguish a yield change from a liquidity shortfall. | Reuse Yield Check's supported program reads, verify units and mark the underlying through CoinGecko and Jupiter. Keep protocol restrictions and stale snapshots explicit. Reserve depth alone cannot guarantee withdrawal. |

Further discovery candidates include holder concentration and repeat trading. See [source limits and tests](research.md). Address growth can reflect custody, shared ownership or bots. Defer these until a repeated user decision is clear.

## How to make the layer useful across assistants

- **Understand the question.** Resolve network, mint, amount, currency and time window explicitly. Reuse the 15 existing checks whenever a combination answers it. Keep the raw input and display label distinct.
- **Run a bounded investigation.** Use CoinGecko for market context. Add direct Solana reads for ownership and permissions, Jupiter for size-specific quotes and Raydium where covered. Limit calls and time. Retain missing evidence and conflicts.
- **Remember only with permission.** Compare the same subject and units under the same methodology. Current history already compares settled signals within a key. A cross-agent history would need explicit workspace identity and consent. Send a notification only for a material change. Keep cancel and expiry visible.
- **Make the result portable.** One result should power a concise text answer, an interactive card where supported and an inspectable receipt. Explain what changed, what remains unknown, source times, and the next check. A signature authenticates TracePier's report. It cannot guarantee the accuracy of an upstream provider.
- **Leave control with the owner.** V1 is read-only. Keep approvals, trade execution, agent wallets and V2 controls out of the beta. The current one-time production follow-up checks token safety only.

## Decision gates

These are proposed experiments and thresholds, with no claimed user results.

1. Collect 60 independently written prompts across all five groups before tuning discovery. Reserve half unseen. Target at least 90% top-three recall and zero automatic calls for ambiguous asset identities. Audit errors by group.
2. Ask five users to run the demo unassisted and explain why the smaller sale still failed. Target four correct explanations in 90 seconds. Compare with their usual tabs or spreadsheet.
3. Invite ten users to choose one position and one threshold. Measure repeat use within seven days, useful alerts per check, duplicate alerts and provider calls. Continue if at least four independently revisit a position and no incomplete check is described as safe. Otherwise interview users about missed context before adding alarms.
4. Track marginal provider, compute and storage cost per resolved investigation including retries. Later test billing for monitored positions or team audit history only with appropriate commercial data rights. Do not assume a sustainable price from free hackathon usage.

The durable asset, if users return, is their consented record of comparable decisions and a growing evaluation set of failures that the checks catch. Validate that hypothesis before growing the catalog.
