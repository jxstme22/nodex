# NodeX

## Power up your agent

NodeX is a **crypto intelligence layer for AI agents**. Give the assistant you already use 15 free Playbooks to investigate market moves, check tokens and trades, review wallets and yield, and flag risks before you sign.

Ask “Why did this pool move?” or “What could this transaction take from my wallet?” Each Playbook compares independent sources and returns an answer with its evidence, disagreements and missing information. A live run includes a signed receipt. Your agent can combine the answers and ask a follow-up. You decide what happens next.

[Explore all 15 Playbooks](https://nodex.wrektz.fun/playbooks) · [Connect your agent](https://nodex.wrektz.fun/agent-guide) · [Try the investigation](https://nodex.wrektz.fun/investigate) · [Powered by CoinGecko API](https://www.coingecko.com/en/api)

## Five ways to use NodeX

| Group | Question | Playbooks |
| --- | --- | --- |
| Check a token | Is it safe to touch? | Token Safety Check, Batch Token Safety, Launch Triage |
| Before a trade | Is the price fair, and can I get out? | Pre-trade Check, Price Sanity Check, Exit Check |
| Before it signs | Allow, review, or deny? | Agent Guard, Transaction Preflight, Transfer Preflight |
| Read the market | Why did it move, and what next? | Market Outlook, Pool Move Explainer, Stablecoin Peg Health |
| Wallets and yield | Is it healthy, and is the yield real? | Wallet Health, Liquid Staking Health, Yield Check |

The beta is read-only. NodeX does not sign or submit transactions. Compatible chat apps can render interactive cards. Other assistants can explain the same results in text.

![Five questions agents can answer with the NodeX Playbooks](docs/playbooks.png)

## Flagship demo · Would the shortlist hold up at your size?

Ask your agent “If I had $1,000 of each of these new Solana tokens, what would I get back?” **Launch Triage** finds leads, **Exit Check** requests sell quotes and **Token Safety Check** looks for warnings. A warning about activity can trigger **Pool Move Explainer**. A smaller order can improve the quote while leaving a warning intact.

[Watch the captioned demo](docs/nodex-demo.mp4) · [Run a live check](https://nodex.wrektz.fun/investigate?live=1) · [Hackathon pitch](docs/pitch.md)

## Try it in one minute

1. Open the [recorded check](https://nodex.wrektz.fun/investigate). It needs no login or keys. The initial screen found three leads. Two went to deeper checks.
2. Under TOWN, select **Try one tenth of the size**. The gap fell from 4.50% to 0.80% on a separate pair of quotes. The token warning remained.
3. Open **Sources and checks**. Follow the partial sample of trades, then compare the two observations for NBR. The later check still found both warnings.
4. For fresh results, choose **Check new pools**, sign in with Privy, choose an amount, pool age and minimum pool value, and run. You can open the individual receipts in your account. A wallet, deposit and trade are unnecessary. All 15 Playbooks are free in the beta.

![Initial shortlist from the recorded Solana investigation](docs/screening.png)

## Run locally

Use Node.js 22.13+ and npm. The recorded case works without credentials and the CLI replay makes no network calls.

```sh
git clone https://github.com/jxstme22/nodex.git
cd nodex
npm ci
npm run check
npm test
node scripts/investigate.mjs --replay 1000 --compare
npm start
```

Open [the local replay](http://127.0.0.1:8787/investigate). Change `PORT` if needed. Local defaults serve the replay without account services.

To run the CLI against the hosted beta, create a **live** API key in your [dashboard](https://nodex.wrektz.fun/dashboard#keys). Supply it privately through `NODEX_API_KEY` in your environment. A test key produces simulated responses and cannot power this live workflow.

```sh
node scripts/investigate.mjs --live 1000 --compare
```

For a self-hosted live browser deployment, copy [.env.example](.env.example) to `.env`. The relevant settings are a dedicated `CRYPTONODE_GATEWAY_DB`, the `playbooks` catalog, the contents of [the free rate card](config/rate-card-v1.json) as `CRYPTONODE_RATE_CARD`, server-side Privy app ID and secret, a Solana RPC URL, and your own permitted CoinGecko and Jupiter access. Use managed CoinGecko access only with appropriate rights. Configure the browser origin in Privy. The CLI's live mode always targets the hosted beta. Keep all keys and database files private.

## What the agent does

Ask a connected assistant “Check new Solana pools under 48 hours old with at least $25,000 in liquidity. What holds up if I sell $1,000?” The [agent instructions](src/web/SKILL.md) describe the same workflow as the [browser and CLI runner](src/web/investigation-agent.js). A connected assistant can interpret the request and explain the evidence. The standalone runner uses deterministic checks and needs no model key.

- **Screen** one page of up to 20 pools and enrich at most three. Select at most two distinct low-risk base mints.
- **Challenge** each lead with an Exit Check and Token Safety Check. Compare the full sale with a small probe. A 3% price gap or 2% size penalty warrants review. A missing route differs from a failed quote request.
- **Investigate** the first suspicious or low-organic-activity flag with one Pool Move Explainer. The main workflow ends after at most six Playbook runs. Each live run uses a zero price cap, a fresh idempotency key and signed receipt verification. The runner gives the initial investigation 60 seconds.
- **Decide** using the individual evidence. Critical signals exclude a token. Missing, conflicting or partial evidence can prevent qualification. A passing result means a candidate for further research. NodeX never trades.
- **Revisit** a flagged token on request. Comparing sizes requests two more quotes using token quantities. A one-time safety watch needs an active live workspace key and can be cancelled while pending. After 15 minutes, refresh the recheck panel to compare with the previous safety check for that mint. It stops after one attempt, including on failure.

![Two comparable token quantities and the underlying warning](docs/size-check.png)

## How CoinGecko API is used

[Powered by CoinGecko API](https://www.coingecko.com/en/api). [Megafilter](https://docs.coingecko.com/reference/pools-megafilter) supplies the initial Solana market sample. [Token Info](https://docs.coingecko.com/reference/token-info-contract-address) and [pools](https://docs.coingecko.com/reference/top-pools-contract-address) provide reported controls, concentration, liquidity and pool age. [Onchain token prices](https://docs.coingecko.com/reference/onchain-simple-price) cross-check the listed price and supply it when Jupiter lacks a price. Jupiter supplies executable quote estimates. NodeX also uses [trades](https://docs.coingecko.com/reference/pool-trades-contract-address-range), candles and [liquidity events](https://docs.coingecko.com/reference/pool-liquidity-events-contract-address) where coverage exists. The selected sample is not exhaustive. A missing last-trade timestamp remains unknown.

## How Solana is used

The Playbooks read Solana mint accounts to cross-check issuance and freeze controls and inspect token extensions. The pool follow-up uses Solana RPC to check finality for a sample of trade signatures. Eight of eight sampled transactions were finalized in the recorded TOWN case. This tells us about settlement. It cannot establish organic demand or unique ownership.

![Second observation of NBR with unchanged warnings](docs/follow-up.png)

## Work built from 1 December 2026

The **Long Tail AI Agents** demo centers on the investigation feature built on 12 December. NodeX already provided a workspace, provider clients, Playbooks, signed receipts and recurring watches. This entry connects discovery, conditional follow-up, two-size comparison, individual evidence and a one-time safety recheck into one task. It adds a credential-free replay, a shared CLI and browser runner, updated agent instructions, and per-pool screening counts on the MCP card. The [replay](src/web/investigation-sample.js) contains selected display fields from actual December 12 runs, including a manual later safety check. It contains no customer receipts. Live results can change. The [tests](tests/investigation.test.mjs) cover incomplete inputs, replay math, decision boundaries and receipt validation.

## Research preview

[Product direction and evidence](docs/intelligence-layer.md) · [Two runnable experiments](labs/README.md)

Run `node labs/try.mjs --replay` to compare two recorded JUP quotes for the same quantity. The wallet sample and fixed-quantity comparison live in the research folder. The production catalog still has 15 Playbooks.

[Research notes and next Playbook candidates](docs/research.md) · [All Playbooks](https://nodex.wrektz.fun/playbooks)

This is a research tool. Quotes can change and do not guarantee a fill. No token check guarantees safety.
