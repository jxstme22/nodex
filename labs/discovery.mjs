// Small, hand-authored diagnostic. One expected primary intent per question.
// These are illustrative prompts, not user logs or a measure of assistant accuracy.
import { discoverTools } from '../src/discovery.mjs';

const prompts = [
  ['token_safety','Can someone freeze my BONK or make more of it?'],
  ['token_safety_batch','I have five tokens. Which ones have red flags?'],
  ['launch_triage','Which new Solana pools from yesterday are worth a look?'],
  ['pre_trade_check','Before I swap SOL for JUP, am I getting a fair deal?'],
  ['price_sanity','My two apps show different prices for JUP. Which is right?'],
  ['exit_check','Can I sell my whole position for USDC?'],
  ['guard','Should I let my bot go ahead with this swap?'],
  ['tx_preflight','What will leave my wallet if I sign this transaction?'],
  ['transfer_preflight','Does this recipient look right before I send USDC?'],
  ['market_outlook','What does the JUP chart look like over 15 minutes?'],
  ['pool_move_explain','Why did this pool move so much in the last hour?'],
  ['peg_health','Is USDC still worth one dollar?'],
  ['wallet_health','Which apps can still move tokens from my wallet?'],
  ['lst_health','Is my staked SOL fully backed?'],
  ['yield_check','Can I actually withdraw my deposit from this lending market?'],
];

let first=0, topThree=0;
for (const [name,query] of prompts) {
  const ids=discoverTools(query).playbooks.map(p=>p.toolId.replace('pb.solana.',''));
  const rank=ids.indexOf(name)+1;
  if (rank===1) first++;
  if (rank>0 && rank<=3) topThree++;
  console.log([name,query,ids.join(', '),rank || 'miss'].join('\t'));
}
console.log(JSON.stringify({first,topThree,total:prompts.length}));
