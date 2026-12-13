# Position review experiments

Two read-only experiments use the existing Playbooks. These run in your terminal. They do not add anything to the production catalog or start a scheduled watch.

## Try the recorded JUP comparison

Run `node labs/try.mjs --replay` after `npm ci`. No network or credentials required. [Recorded display fields](jup-replay.json) come from two verified live Exit Checks via an isolated local TracePier gateway. The sanitized replay omits the private receipts, so it can reproduce the arithmetic only.

| 10,000 JUP into USDC on December 12, 2026 | 02:02:29 UTC | 02:03:34 UTC |
| --- | ---: | ---: |
| Listed position at Jupiter's price | $1,954.99 | $1,955.83 |
| Estimated proceeds at Jupiter's quote | $1,953.79 | $1,954.37 |
| Gap from listed price | 6.1 basis points | 7.5 basis points |
| Size penalty against a small quote | 3.8 basis points | 3.9 basis points |

The position gained $0.84 on paper and $0.58 in quoted proceeds. A basis point is 0.01 percentage points. The gap widened by 1.4 basis points. Neither warning threshold was crossed. TracePier used CoinGecko for the price cross-check and Solana for token details. The route labels changed. These two observations cannot establish why the gap changed. Both last-trade times were unavailable. The quotes are historical estimates.

## Run a fresh comparison or a wallet sample

Use a live TracePier workspace key privately in the `TRACEPIER_API_KEY` environment variable. Each request uses the hosted free beta with a zero price ceiling, an idempotency key and the existing signed receipt verifier. Calls count against the workspace allowance. Never pass a wallet secret. Live output contains private run IDs.

```sh
node labs/try.mjs --pair JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN 10000
node labs/try.mjs --wallet "$PUBLIC_WALLET_ADDRESS"
```

- **Liquidity Exit Watch.** One Exit Check, a 65-second wait and a second Exit Check. The same token quantity, output asset, method revision and price reference are required. It flags new threshold crossings and retains warnings. A reported missing route, price disagreement and missing data are separate outcomes. Use Ctrl+C to stop. There is no stored subscription.
- **Wallet Exit Review.** One Wallet Health run and up to three Exit Checks by largest priced token position. It combines accounts for the same mint, excludes native SOL and USDC, reports unpriced accounts separately, and withholds comparisons with missing decimals or partial wallet coverage. Figures use Wallet Health's Jupiter marks, with a separate CoinGecko cross-check on each quote. The prototype has no independent wallet balance check. It cannot establish what a simultaneous sale would return.
- **Discovery diagnostic.** `node labs/discovery.mjs` prints the hand-written questions, expected intents and catalog matches. Rerun after catalog edits. Use new, independently labeled prompts for evaluation.

Run `node --test labs/*.test.mjs` to check both prototypes. The wallet tests use synthetic fixtures. No customer wallet was queried.
