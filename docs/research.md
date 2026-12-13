# Additional research on Solana token checks

See [the product roadmap](intelligence-layer.md) for the recommended sequence across all five Playbook groups. The table below ranks the original shortlist ideas within that use case.

12 December 2026 · Product research for TracePier

## Recommendation

**Build Liquidity Exit Watch next.** Someone who saved a token yesterday needs to know whether the same number of tokens could still be sold today. That is a reason to return even if they never discover a new coin. The free beta currently has 15 Playbooks. The following ideas are research proposals.

In the [public case](https://tracepier.fun/investigate), TOWN showed $9.61 million in daily volume. On a fresh pair of quotes, the gap on the original quantity was 4.50%, versus 0.80% on a tenth of that quantity. One difference in quantity mattered more than a headline volume number. This is one case, so validate demand before expanding the catalog.

| Priority | Question | Proposed Playbook | What would change the user's decision |
| --- | --- | --- | --- |
| 1 | Can I still sell the same amount? | Liquidity Exit Watch | Separates a falling token price from a worsening sell quote. |
| 2 | Are more people holding it, or is supply getting concentrated? | Holder Growth Check | Compares the holder trend with concentration instead of celebrating a rising count. |
| 3 | Is the activity coming from a small group? | Trading Activity Check | Shows how much observed activity comes from repeat addresses when the sample supports that calculation. |
| 4 | Which holdings have the biggest gap between displayed value and sell quotes? | Wallet Exit Review | Shows which large positions drive the gap, alongside assets with no usable quote. |

## 1. Liquidity Exit Watch

- Save the mint, pool, token quantity, exit asset, reference price, quoted proceeds, quote time and receipt. Recheck the identical quantity. Report the change in listed value separately from the change in the gap. Retain the initial reference provider, or mark a changed provider as a break in comparability.
- Use [CoinGecko liquidity events](https://docs.coingecko.com/reference/pool-liquidity-events-contract-address) and [onchain reference prices](https://docs.coingecko.com/reference/onchain-simple-price). Compare the reference with Jupiter's small and full quotes. Check Solana finality for sampled event signatures. A pool withdrawal and a worse quote can coincide without proving causation. Jupiter may route elsewhere.
- CoinGecko lists PumpSwap and Meteora DAMM v2 for Solana events. Show unsupported coverage explicitly. On other venues, a quote comparison can stand alone. An outage cannot establish that a route disappeared.
- Pilot with an opt-in second observation. Show a new review when the gap crosses the current 3% warning, the size penalty crosses 2% or a route disappears. Suppress repeated identical states. Let users cancel. The current one-time check covers Token Safety only.
- Validate with stable-price/worse-quote, lower-price/same-gap, routing change, missing data, unsupported venue and unchanged cases. Ask five users to identify which factor changed without help.

## 2. Holder Growth Check

[Historical holder counts](https://docs.coingecko.com/reference/token-holders-chart-token-address) and [top holders](https://docs.coingecko.com/reference/top-token-holders-token-address) support Solana. Join observations by timestamp. Capture concentration at both times before inferring a trend. Check current mint supply and sampled balances through Solana RPC. Group accounts by owner only where ownership is resolved. Treat custody, exchange and pool addresses as possible pooled ownership. The seven-day chart has irregular observations and the top list is capped at 40 on Solana. Both endpoints are in beta. An address count cannot measure unique people.

## 3. Trading Activity Check

Start with [pool trades](https://docs.coingecko.com/reference/pool-trades-contract-address-range). Compare observed traders with [top traders](https://docs.coingecko.com/reference/top-token-traders-token-address) and Jupiter activity flags. Confirm a sample of transactions with Solana RPC. Match time windows before computing shares. The beta top-trader endpoint excludes stablecoins and wrapped native assets, only covers tokens created after 1 September 2023 and caps responses at 50 traders. A ranked subset alone cannot establish the fraction of total volume, common wallet control or manipulation.

## 4. Wallet Exit Review

For a public address supplied by its owner, compare [CoinGecko wallet balances](https://docs.coingecko.com/reference/wallet-token-balances) with Solana token accounts and request Jupiter quotes for the largest three supported fungible positions. Report coverage in dollars. Avoid adding unpriced balances as zeros or describing simultaneous liquidation as guaranteed. Keep addresses out of public examples. The local wallet experiment samples Jupiter-priced positions and checks quotes. Adding a second source for wallet balances still requires validation.

## Evidence and rollout

[CoinGecko's case studies](https://www.coingecko.com/en/api/case-studies) and [ChainGPT's retrieval example](https://www.coingecko.com/learn/chaingpt-case-study) support grounding answers in retrieved observations. They do not validate demand for TracePier. The [Builder Kit](https://faint-thicket-5vqq.here.now/) and the [AI Agents track](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data) emphasize live data, usefulness, repeatability and reliable independent action. The priority order above is a product judgment. Before activating any new endpoint, check plan entitlement, sample coverage, rate limits and provider terms for each endpoint. The hackathon access is time-limited. Keep data attribution visible and do not charge for use of the hackathon key.
