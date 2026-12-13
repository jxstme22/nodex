# <img alt="" width="36" src="docs/mintlify/images/tracepier.svg"> TracePier

## Power up your agent

TracePier gives AI agents **28 free crypto research Playbooks**. Find new Solana pools, check a sale at your size, compare Meteora liquidity positions, or follow changes in a market. Results show what the sources agree on, where evidence is partial, and what TracePier signed for the run.

[Try the investigation](https://tracepier.fun/investigate) · [Mintlify docs](https://tracepier.fun/docs) · [Browse all 28 Playbooks](https://tracepier.fun/playbooks) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/fun.tracepier%2Ftracepier/versions/latest) · [Captioned walkthrough](docs/tracepier-demo.mp4)

## Try the demo

*If I held $1,000 of these recently launched Solana tokens, what could I actually sell them for?*

1. Open the [recorded investigation](https://tracepier.fun/investigate). It screened a page of 20 pools and took two tokens into deeper checks. Neither cleared. No account or API key is needed to replay it.
2. Open TOWN and select **Try one tenth of the size**. In a separate pair of quotes, reducing the quantity narrowed the quote gap from **4.50% to 0.80%**. The safety warning stayed.
3. Open **Sources and checks** to see which trades were sampled and what the follow-up could verify. For fresh quotes and observations, open the [live investigation](https://tracepier.fun/investigate?live=1) and sign in with Privy.

![The recorded shortlist showing two deeper investigations and their decisions](docs/screening.png)

![Two sale sizes for the same token with the original warning still visible](docs/size-check.png)

## What TracePier can check

| Desk | Playbooks |
| --- | --- |
| Trenching | Check This Call, Find a Second Wave, Who’s Still In?, Price My Exit, Replay My Trade |
| Meteora LP | Find Fee-Paying Pools, Compare Ranges, LP Session Replay, Reset or Wait?, Did Fees Beat Holding? |
| Follow a wallet | Can I Keep Up?, Trade, LP or Pass?, What Changed? |
| Token checks | Token Safety Check, Batch Token Safety, Launch Triage |
| Trade checks | Pre-trade Check, Price Sanity Check, Exit Check |
| Before signing | Agent Guard, Transaction Preflight, Transfer Preflight |
| Markets | Market Outlook, Pool Move Explainer, Stablecoin Peg Health |
| Wallets and yield | Wallet Health, Liquid Staking Health, Yield Check |

All 28 Playbooks are free during the hosted V1 beta. They run read-only checks and return results with signed receipts. Clients that support MCP Apps can render interactive cards. Compatible clients can also discover six Skills, run background wallet comparisons with MCP Tasks, and poll eight MCP Events feeds when new observations settle. [Playbook catalog and IDs](https://tracepier.fun/docs/playbooks/catalog) · [Live API catalog](https://tracepier.fun/v1/playbooks)

## Connect your agent

Use [the Mintlify setup guide](https://tracepier.fun/docs/mcp/connect) or give your assistant this instruction:

```text
Set up TracePier using https://tracepier.fun/SKILL.md
```

Clients with MCP sign-in can connect to `https://tracepier.fun/mcp/oauth`. For bearer-key setup, use Streamable HTTP at `https://tracepier.fun/mcp` and a live key from your [dashboard](https://tracepier.fun/dashboard#keys). Keep the key in your client’s secret settings. [REST quickstart](https://tracepier.fun/docs/api/playbooks)

## Run locally

Install Node.js 22.13 or newer. The recorded replay needs no keys and makes no provider requests.

```sh
git clone https://github.com/jxstme22/tracepier.git
cd tracepier
npm ci
node scripts/investigate.mjs --replay 1000 --compare
npm start
```

Open the [local investigation](http://127.0.0.1:8787/investigate) while the server is running. The CLI and browser share the same investigation runner. For fresh data through the CLI, create a live key in the hosted dashboard, set `TRACEPIER_API_KEY` privately, then run `node scripts/investigate.mjs --live 1000 --compare`.

If you’re self-hosting with live data, copy [`.env.example`](.env.example) to `.env` and fill in your permitted provider credentials. Keep the gateway database and signing key private. Run the syntax checks, test suite, and disposable 28-Playbook REST and MCP verification with:

```sh
npm run check
npm test
npm run test:playbooks
```

## How CoinGecko API is used

CoinGecko Megafilter supplies the initial Solana pool sample. Token Info, onchain token prices, and pool trades add holder, pricing, and market activity evidence. Market Outlook uses CoinGecko candles where available. Jupiter quotes the proposed sale at the requested size, and TracePier compares the estimated proceeds with the reference price. CoinGecko data drives discovery and the comparisons behind the investigation. [Data by CoinGecko API](https://www.coingecko.com/en/api/) · [Endpoint overview](https://docs.coingecko.com/reference/endpoint-overview)

## How Solana is used

TracePier reads Solana mint accounts to verify issuance and freeze controls, inspects token extensions, and checks sampled trade signatures for finality. The Meteora Playbooks read onchain pool and position accounts. Quotes estimate proceeds. The research workflow sends no transactions.

![The recorded later safety observation for NBR showing the warnings that persisted](docs/follow-up.png)

## What we built for Long Tail

On December 12, 2026, we built the investigation workflow for the Long Tail AI Agents track on top of the existing TracePier workspace, Playbooks, and signed receipts. It screens recent pools, checks up to two tokens with **Exit Check** and **Token Safety Check**, and follows up on a warning with **Pool Move Explainer**. You can compare sale sizes or request one later safety recheck. The public replay and shared browser and CLI runner were built for this entry. [Hackathon pitch](docs/pitch.md) · [AI Agents track](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data/)
