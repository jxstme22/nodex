// Generates an Agent Skills (agentskills.io) SKILL.md for one Playbook. Served at /playbooks/{id}/SKILL.md.
const USES = {
  'pb.solana.token_safety': 'the user asks whether a Solana token is safe, a rug, a honeypot, or who controls it, or before the agent interacts with an unfamiliar mint',
  'pb.solana.pre_trade_check': 'the user or agent is about to swap on Solana and wants to know whether the route, price, and received token are acceptable',
  'pb.solana.launch_triage': 'the user asks to go trenching, find new Solana pools or screen a launch. Set focus to traders5m for distinct addresses, volume5m for dollars, pace for acceleration, newest for age or liquidity for pool value. Read each pool’s risk separately',
  'pb.solana.price_sanity': 'the user or agent needs to know whether a Solana token price is current, consistent across sources, and tradable at size before relying on it',
  'pb.solana.market_outlook': 'the user wants an outlook, levels to watch, or a conditional trade scenario for a CoinGecko-listed coin or Solana mint. Pass their requested timeframe as 15m (Solana), 1h, 4h, or 1d. If omitted, the default is 4h and daily',
  'pb.solana.peg_health': 'the user asks whether a Solana stablecoin is holding its peg or whether a large stablecoin position can be exited',
  'pb.solana.yield_check': 'the user is considering depositing into Jupiter Lend and wants to know if the yield is real and the money can come back out',
  'pb.solana.pool_move_explain': 'the user asks why a Solana pool or token price moved, pumped, or dumped in the last hours',
  'pb.solana.transfer_preflight': 'the user or agent is about to send SOL or a token on Solana and should confirm the recipient is a real wallet and the transfer can succeed',
  'pb.solana.tx_preflight': 'the user or agent is about to sign a Solana transaction it did not build itself, or wants to know what a transaction will do before signing',
  'pb.solana.exit_check': 'the user holds a Solana token and asks whether they can sell it, at what cost, or whether a position is too large to exit',
  'pb.solana.wallet_health': 'the user asks whether a Solana wallet is safe, has risky approvals, frozen or empty accounts, or enough SOL for fees',
  'pb.solana.lst_health': 'the user asks whether a Solana liquid staking token such as JitoSOL, bSOL, or jupSOL is trading at fair value or can be swapped back to SOL',
  'pb.solana.token_safety_batch': 'the user wants several Solana tokens screened at once, such as a watchlist or the tokens in a wallet',
  'pb.solana.guard': 'the agent is about to sign a Solana transaction, send SOL or a token, or place a swap, and needs a yes or no first',
  'pb.solana.check_call': 'someone shared a mint, ticker or Pump.fun link and the user wants to check the tip. Pass the time they saw it as seenAt if known. For ambiguous names show candidates and confirm the mint before continuing',
  'pb.solana.second_wave': 'the user wants to find new pairs where buyers returned after a lull. Compare three consecutive windows and explain any missing coverage. An empty shortlist is a valid result',
  'pb.solana.still_in': 'the user asks if early buyers, a creator or a specific wallet still hold a token. Use walletAddress for a particular owner or poolAddress to sample one market. Distinguish transfers from sales and a sample from all holders',
  'pb.solana.price_exit': 'the user wants sale estimates for a quarter, half and all of a position. Confirm the mint and pass the full balance as amountRaw in atomic units. Report route minimums alongside quotes and flag unavailable sizes',
  'pb.solana.replay_trade': 'the user wants to reconcile a wallet balance after trading. Pass the mint and owner, plus exact signatures if available. Separate token flows, network fees, tips and deposits from a quote for remaining units',
  'pb.solana.fee_pools': 'the user wants to find active Meteora pools paired with SOL. Optionally narrow by mint. Show two-way activity and concentration alongside estimated fees. Pool fees cannot establish the return of an individual position',
  'pb.solana.compare_ranges': 'the user is choosing bin widths or Spot, Curve, Bid-Ask or SOL-only liquidity for a classic Meteora pool. Compare inventory and conversion costs under the same budget and price moves',
  'pb.solana.lp_session': 'the user wants to replay a Meteora wallet’s recent deposits, withdrawals, fee claims or range changes. Use wallet for the owner and optionally restrict by pool or position. Explain gaps before treating a close as an exit',
  'pb.solana.reset_or_wait': 'a Meteora position is out of range or the user is considering rebalancing. Supply positionAddress or both lowerBin and upperBin. Compare waiting, withdrawing and recentering including reset costs',
  'pb.solana.fees_vs_hold': 'the user wants to compare a closed Meteora position against holding the original tokens at current prices. Separate fees, inventory drift and network costs. Leave incomplete histories unpriced',
  'pb.solana.keep_up': 'the user asks whether they could have followed trades or LP moves after a delay. For traders use tokenAddress and optionally walletAddress with consecutive signatures. For Meteora use mode lp with walletAddress and optionally positionAddress. Report exits and unknowns separately. Timing alone cannot establish achievable returns',
  'pb.solana.trade_or_lp': 'the user is comparing buying the token, providing liquidity or keeping SOL. Use the same capitalSol for each scenario. State the price and cost assumptions and fees required to break even',
  'pb.solana.what_changed': 'the user asks what changed since an earlier research run. Reuse its playbookId and arguments without format in the same workspace. This needs history access. If there is no matching baseline, say so',
};
const GUARD_ID = 'pb.solana.guard';

export function playbookSkillName(id) {
  return `tracepier-${id.replace(/^pb\./, '').replace(/[._]/g, '-')}`.slice(0, 64);
}

function money(micros) {
  return `$${(micros / 1_000_000).toFixed(micros % 1_000 ? 6 : 3).replace(/0+$/, '').replace(/\.$/, '')}`;
}

function genericSections(origin, price, playbook) {
  return `## Run it

1. Over MCP (\`${origin}/mcp\`), call \`run_playbook\` with \`playbookId: "${playbook.id}"\`, the \`arguments\`, and an \`idempotencyKey\` you keep for retries. Pass \`maxCostMicros\` if the user set a spending ceiling. Chat apps that support MCP Apps show the answer as a card.
2. Over REST, send \`POST ${origin}/v1/playbooks/run\` with \`{ "playbookId": "${playbook.id}", "arguments": { ... } }\` and an \`Idempotency-Key\` header.
3. To show the price before running, call \`quote_tool\`, then \`run_quoted_tool\` with the \`quoteId\`, the same \`arguments\`, and a fresh \`idempotencyKey\`.

${price} At most ${playbook.maxProviderCalls} provider calls are made.

## Read the result

The result follows the TracePier Playbook contract (\`GET ${origin}/v1/playbooks\` includes its JSON Schema):

- \`riskLevel\`: \`high\` if any signal is critical, \`elevated\` if any is a warning, \`unknown\` if a core source failed, otherwise \`low\`.
- \`signals\`: sorted by severity. Report every \`critical\` and \`warning\` signal with its title. Each lists its \`sources\` and \`threshold\`.
- \`checks\`: the same field as each source reported it, and whether they agree. Mention any check with \`agree: false\`.
- \`summary\`: normalized facts. \`coverage\`: which sources answered. \`caveats\`: limits to mention.`;
}

function guardSections(origin, price, playbook) {
  return `## Run it

1. Over MCP (\`${origin}/mcp\`), call \`guard_action\` with \`action\`, that action's fields, \`maxCostMicros\` (at least the price below), and an \`idempotencyKey\`. Reuse the key if you retry: the same key returns the first receipt and is not charged again.
2. Over REST, send \`POST ${origin}/v1/guard\` with the same fields as JSON, \`Authorization: Bearer cnk_...\`, and an \`Idempotency-Key\` header. The response is \`{ decision, run, replayed }\`.

${price} At most ${playbook.maxProviderCalls} provider calls are made.

## Read the result

- \`decision.verdict\`: \`allow\` means go ahead. \`review\` means stop, show the reasons to the user, and continue only with their approval. \`deny\` means do not sign, send, or swap.
- \`decision.reasons\`: why, in plain language. \`decision.matched\`: the rules that fired, each with \`ruleId\`, \`action\` (block or warn), and \`reason\`. \`decision.source\` is \`default+workspace\` when the workspace policy applied.
- \`run.result.data\`: the full result of the Playbook that ran (\`data.guard.delegate\` names it), with \`riskLevel\`, \`signals\`, and \`checks\`. Report every \`critical\` and \`warning\` signal.
- \`run.attestation\`: the signed receipt. Anyone can check it with \`POST ${origin}/v1/attestations/verify\`.
- A check that cannot complete returns \`review\` and is not charged. Never treat a failed check as \`allow\`.`;
}

export function buildPlaybookSkill(playbook, { origin = 'https://tracepier.fun', priceMicros, agentControls = false } = {}) {
  const use = USES[playbook.id] ?? 'the task matches the description below';
  const guard = playbook.id === GUARD_ID;
  const description = (guard
    ? `Run TracePier ${playbook.name} when ${use}. One call returns allow, review, or deny with reasons and a signed receipt.`
    : `Run the TracePier ${playbook.name} Playbook when ${use}. One call returns graded signals and a risk level from several cross-checked sources instead of raw data.`).slice(0, 1024);
  const example = JSON.stringify(playbook.examples?.[0] ?? {});
  const inputs = Object.entries(playbook.input).map(([name, text]) => `- \`${name}\`${playbook.required.includes(name) ? ' (required)' : ''}: ${text}`).join('\n');
  const price = priceMicros === undefined ? 'Check `pricing` from `list_playbooks` or `GET /v1/tools/' + playbook.id + '`.'
    : priceMicros === 0 ? 'Live runs are free during the TracePier beta.'
    : `The current price is ${money(priceMicros)} per fulfilled run. Failed runs and runs that report no data are free.`;
  return `---
name: ${playbookSkillName(playbook.id)}
description: ${description}
---

# TracePier ${playbook.name}

${playbook.description}

Use this when ${use}. It needs a TracePier API key. Setup is in the general guide at ${origin}/SKILL.md.

## Inputs

${inputs}

Example arguments: \`${example}\`

${guard ? guardSections(origin, price, playbook) : genericSections(origin, price, playbook)}
${guard && agentControls ? '- If TracePier returns an approval request, wait for the workspace owner to approve it and check the status with `get_approval` before continuing.' : ''}

Show a card by default using MCP Apps or the host's own inline widget. In text-only chat, link to the signed-in dashboard at ${origin}/dashboard#usage/ followed by the run ID. Use the existing result when rendering. [TracePier rendering guide](${origin}/PLAYBOOK-CARDS.md)
${playbook.id === 'pb.solana.market_outlook' ? 'Include an interactive candlestick chart from `summary.chart.candles` when available. Use UTC and a selectable OHLC readout.' : ''}

Present the result as observed data, not as advice to buy or sell.
`;
}
