# TracePier · Power up your agent

TracePier gives your AI agent 28 crypto Playbooks. Find new Solana pools, check what a sale would return, compare Meteora liquidity ranges, or follow changes in a pool. Your assistant can combine checks and show where sources disagree. Live results come with signed receipts, and partial coverage is visible in the result.

Our flagship demo asks a question a price chart cannot answer. “If I held $1,000 of these new Solana tokens, what could I actually sell them for?” Four Playbooks work together. CoinGecko finds recent pools and supplies market context. TracePier checks token controls on Solana, requests Jupiter sell quotes and investigates suspicious activity using a sample of trades.

In the recorded case, a pool showed $9.61 million in daily volume. The quote for $1,000 of TOWN was just $953.67. In a separate comparison, cutting the quantity by 90% narrowed the gap from 4.50% to 0.80%. The token warning remained. Neither candidate cleared the checks.

The December 12 feature connects existing Playbooks into one investigation with a replay, live checks, size comparisons and an optional one-time safety recheck. In a separate live test, a scheduled Muse task reported an actual BONK/SOL liquidity decline and displayed the signed alert without another prompt. Try the investigation replay without an account. All 28 Playbooks are free during beta. TracePier estimates and reports. [Powered by CoinGecko API](https://www.coingecko.com/en/api)

[Replay the investigation](https://tracepier.fun/investigate) · [See the catalog](https://tracepier.fun/playbooks) · [Watch the captioned walkthrough](tracepier-demo.mp4)

## The 28 Playbooks

| Group | Question | Playbooks |
| --- | --- | --- |
| Trenching | Did buyers come back, and can I still get out? | Check This Call, Find a Second Wave, Who’s Still In?, Price My Exit, Replay My Trade |
| Meteora LP | Did fees cover the cost of changing inventory? | Find Fee-Paying Pools, Compare Ranges, LP Session Replay, Reset or Wait?, Did Fees Beat Holding? |
| Follow a wallet | Would I have been in time? | Can I Keep Up?, Trade, LP or Pass?, What Changed? |
| Check a token | Is it safe to touch? | Token Safety Check, Batch Token Safety, Launch Triage |
| Before a trade | Is the price fair, and can I get out? | Pre-trade Check, Price Sanity Check, Exit Check |
| Before it signs | Allow, review, or deny? | Agent Guard, Transaction Preflight, Transfer Preflight |
| Read the market | Why did it move, and what next? | Market Outlook, Pool Move Explainer, Stablecoin Peg Health |
| Wallets and yield | Is it healthy, and is the yield real? | Wallet Health, Liquid Staking Health, Yield Check |

## What is new for Long Tail

The workspace, Playbooks and receipt system already existed. The December 12 investigation connects Launch Triage, Exit Check, Token Safety Check and Pool Move Explainer. It compares sale sizes, follows up on a warning and lets the user request a single later check. The browser and command line share the same decision logic. Quotes are estimates. A receipt proves what TracePier reported, and the underlying data can change.
