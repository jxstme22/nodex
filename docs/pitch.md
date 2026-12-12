# NodeX · Power up your agent

NodeX gives your AI agent 15 crypto Playbooks. Ask about a market move, check a token, compare a trade, review wallets and yield, or inspect a transaction before signing. Your assistant can combine the checks, show where sources disagree and tell you what it still cannot verify. Each live run comes with a signed receipt.

Our flagship demo asks a question a price chart cannot answer. “If I held $1,000 of these new Solana tokens, what could I actually sell them for?” Four Playbooks work together. CoinGecko finds recent pools and supplies market context. NodeX checks token controls on Solana, requests Jupiter sell quotes and investigates suspicious activity using a sample of trades.

In the recorded case, a pool showed $9.61 million in daily volume. The quote for $1,000 of TOWN was just $953.67. In a separate comparison, cutting the quantity by 90% narrowed the gap from 4.50% to 0.80%. The token warning remained. Neither candidate cleared the checks.

The December 12 feature connects existing Playbooks into one investigation with a replay, live checks, size comparisons and an optional one-time safety recheck. Try the replay without an account. All 15 Playbooks are free during beta. NodeX never trades. Powered by CoinGecko API.

[Replay the investigation](https://nodex.wrektz.fun/investigate) · [See the catalog](https://nodex.wrektz.fun/playbooks) · [Watch the captioned walkthrough](nodex-demo.mp4)

## The 15 Playbooks

| Group | Question | Playbooks |
| --- | --- | --- |
| Check a token | Is it safe to touch? | Token Safety Check, Batch Token Safety, Launch Triage |
| Before a trade | Is the price fair, and can I get out? | Pre-trade Check, Price Sanity Check, Exit Check |
| Before it signs | Allow, review, or deny? | Agent Guard, Transaction Preflight, Transfer Preflight |
| Read the market | Why did it move, and what next? | Market Outlook, Pool Move Explainer, Stablecoin Peg Health |
| Wallets and yield | Is it healthy, and is the yield real? | Wallet Health, Liquid Staking Health, Yield Check |

## What is new for Long Tail

The workspace, Playbooks and receipt system already existed. The December 12 investigation connects Launch Triage, Exit Check, Token Safety Check and Pool Move Explainer. It compares sale sizes, follows up on a warning and lets the user request a single later check. The browser and command line share the same decision logic. Quotes are estimates. A receipt proves what NodeX reported, and the underlying data can change.
