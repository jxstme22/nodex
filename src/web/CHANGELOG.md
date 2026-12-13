# TracePier changelog

## December 13, 2026 · Live API keys

Create a TracePier API key under **API keys** in the dashboard, or sign in from a supported MCP client. Playbooks use live data and are free during the beta. If your agent was connected with a test key, reconnect it with a live key.

What changed for people and agents using TracePier, and what is still in development.

## December 13, 2026 — TracePier V1

- **28 free Playbooks.** Research tokens, pools and wallets with live data and signed receipts. Sign in and create a live API key to run a Playbook.
- **Interactive cards.** Continue from a result in Trenching Terminal or Meteora LP Workbench. The light cards have clearer figures and a simpler Details and sources control. Existing card links still work.
- **Skills and wallet research.** Supported MCP clients can load six guides and follow wallet comparisons as they finish.
- **Pool alerts.** Follow Launch Triage for newly created shortlisted pools, or watch for a drop in reported liquidity on a specific pool. The liquidity alert defaults to 20% and supports a custom threshold. Scheduled watches can supply new reports. Client support determines how alerts are delivered.

## December 11, 2026 — Free Playbooks beta live

- **15 Playbooks, free during the beta.** Live runs use TracePier's CoinGecko access. Test keys still run on recorded sandbox data.
- **API changes.** The beta catalog lists and runs Playbooks. Existing raw-source and computed tools are no longer offered in this profile. Pool Watch and Launchpad Survival are out of the beta catalog. Playbooks return compact results.
- **Run a Playbook in one call.** MCP `run_playbook` and REST `POST /v1/playbooks/run` quote and run a Playbook. Reuse the idempotency key to retry. The separate quote and run calls still work for Playbooks. [Agent guide](/SKILL.md)
- **Agent Guard.** Guard returns allow, review, or deny with its reasons. The beta leaves approval requests and agent-key limits for V2. MCP clients can read Guard's verdict from `guard_action`.
- **Run cards.** Supported chat apps can render `ui://tracepier/v1.1/run-card.html`, including the Market Outlook chart. Earlier card links still work.
- **Wallet.** View your balance and top-up history, and add optional USDC credit with Solana Pay. All 15 Playbooks remain free during the beta.
- The dashboard's **Agents** preview is marked **Soon**. The beta hides Approvals, Budgets, Guardrails, and Settings. The home page includes a new hero video and a glossary for newcomers.

## December 10, 2026 — Skills-only prototype

This profile was tested locally and has not launched. It uses computed skills and Playbooks with a workspace CoinGecko key for live CoinGecko data. The workspace adds its key under **Controls**, where TracePier stores it encrypted and displays a masked copy. Quotes record which provider key they used and fail without a charge if it changes before the run.

## December 9, 2026: agent keys, approvals, test keys, webhooks, MCP sign-in

**Agent keys with a daily limit.** Create an agent key in **API keys**. It can run tools, Playbooks, and Agent Guard, but cannot change settings. Give it a daily limit in USD and an approval threshold. Agent Guard values each transfer or swap from the CoinGecko prices in its evidence. An action over the day's remaining limit is denied. An action above the threshold goes to a person.

**Approvals.** When Agent Guard returns `review` for a key, TracePier opens an approval request. Approve or deny it under **Approvals** in the dashboard, or with a live secret key that is not the one that asked. The decision is signed with TracePier's Ed25519 key and bound to the exact action (its input hash). Requests expire after 30 minutes.

- REST: `GET /v1/approvals`, `GET /v1/approvals/{id}`, `POST /v1/approvals/{id}/approve` and `/deny`, `POST /v1/approvals/verify`.
- MCP: `get_approval`, `get_allowance`. `guard_action` now returns `approval` on review.
- `GET /v1/me` and `GET /v1/allowance` show what the calling key is and, for an agent key, today's limit and spend.

**Test keys.** A test key runs every tool, Playbook, and Agent Guard for free against a recorded sandbox: SOL, USDC, BONK, and a planted scam token. Nothing reaches live providers. `GET /v1/sandbox` (MCP: `get_test_world`) lists the tokens, wallets, and ready-made Guard examples.

**MCP sign-in.** An MCP client that supports OAuth can connect to `https://tracepier.fun/mcp/oauth` without a pasted key. You sign in to the dashboard and choose what it gets: an agent key with a daily limit (the default) or a secret key, live or test. The key appears under **API keys** as `<client> (MCP)`, expires in 90 days, and can be paused or revoked like any other. `/mcp` with a pasted key works as before.

**Scoped keys.** Keys are secret or agent, live or test, and carry scopes. Only a live secret key can change policies, webhooks, or approvals. `GET /v1/keys/types` lists the scopes. Existing keys keep full access.

**Webhooks.** Add up to five endpoints under **Controls**, `POST /v1/webhooks`. Events: `approval.requested`, `approval.decided`, `approval.expired`, `guard.denied`, `run.settled`, `balance.low`, `topup.credited`, `watch.result`, `workspace.paused`, `workspace.resumed`, and `test.ping`. Each delivery has a stable event ID and a `tracepier-signature: t=…,v1=…` header (HMAC-SHA256 over `t.body`). Failed deliveries retry for about nine hours. Rotate a secret and both sign for 24 hours. Send a test event, or resend a delivery.

**Kill switch.** Pause every API key in the workspace at once from **Controls**. Keys get `WORKSPACE_PAUSED` and watches hold until you resume. You can also pause one key.

**Needs attention.** The dashboard's first screen lists what needs a person (waiting approvals, failing webhooks, low balance, stopped watches, expiring keys), a setup checklist, and the last 24 hours of runs.

**Smaller changes**

- Every response has an `X-Request-Id` header. Send your own (up to 64 letters, digits, `.`, `_`, `-`) to trace a call.
- Each saved policy is kept as a numbered version: `GET /v1/policy/versions` and `GET /v1/policy/versions/{n}`.
- The audit log under **Controls** shows who changed keys, policies, webhooks, approvals, MCP sign-ins, and the kill switch.
- `/llms.txt` lists every guide an agent can read. Install the TracePier skill with `npx skills add https://tracepier.fun`.

## December 8, 2026: Agent Guard

- **Agent Guard** (`pb.solana.guard`, $0.025): one call before an agent signs, sends, or swaps. Returns `allow`, `review`, or `deny` with reasons, evidence, and a signed receipt. REST `POST /v1/guard`, MCP `guard_action`.
- **Guardrails** in the dashboard: workspace policy, Playbook watches, and receipt verification.
- MCP clients without a key can list and search the catalog.

## December 8, 2026: preflight Playbooks, signed receipts, policies, watches

- Six Playbooks: Transaction Preflight, Transfer Preflight, Exit Check, Wallet Health, LST Health, and Token Safety Batch.
- Every settled run carries an Ed25519 attestation. Keys at `/.well-known/tracepier-attestation.json`, check at `POST /v1/attestations/verify`.
- Workspace policies (`PUT /v1/policy`), run history with diffs, and scheduled watches with signed webhooks.

## December 7, 2026: Tools and Playbooks

- Every catalog entry has a `class`: `source`, `computed`, or `playbook`.
- Playbooks: Price Sanity, Peg Health, Yield Check, and Pool Move Explain. Every Playbook result has cross-source `checks[]`.
