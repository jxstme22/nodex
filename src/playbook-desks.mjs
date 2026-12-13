// Keep the public "playbooks" API category stable. Desks are a presentation and discovery aid.
export const DESKS = [
  { id:'trenching', name:'Trenching', question:'Is this token still drawing buyers?',
    intro:'Check a tip, follow early buyers and see what selling part of your position could return.',
    tools:['check_call','second_wave','still_in','price_exit','replay_trade'] },
  { id:'meteora', name:'Meteora LP', question:'Did the fees cover my losses?',
    intro:'Find active pools, compare price ranges and see which coins you could get back as prices move.',
    tools:['fee_pools','compare_ranges','lp_session','reset_or_wait','fees_vs_hold'] },
  { id:'decisions', name:'Follow a wallet', question:'Could I have followed in time?',
    intro:'Replay the delay, compare buying with providing liquidity and check what changed since your last look.',
    tools:['keep_up','trade_or_lp','what_changed'] },
  { id:'tokens', name:'Token checks', tools:['token_safety','token_safety_batch','launch_triage'] },
  { id:'market', name:'Prices & trades', tools:['pre_trade_check','price_sanity','exit_check','market_outlook','pool_move_explain'] },
  { id:'wallets', name:'Wallets & yield', tools:['wallet_health','lst_health','yield_check','peg_health'] },
  { id:'guard', name:'Before signing', tools:['guard','tx_preflight','transfer_preflight'] },
];
const byId = new Map(DESKS.flatMap(d => d.tools.map(key => ['pb.solana.' + key, d])));
export const deskFor = id => byId.get(id)?.id;
export const RESEARCH_IDS = DESKS.filter(d=>d.question).flatMap(d=>d.tools.map(key=>'pb.solana.'+key));

export function researchGroups(definitionFor) {
  return DESKS.filter(d=>d.question).map((desk, i) => {
    const tools = desk.tools.map(key => definitionFor('pb.solana.'+key));
    if (tools.some(t=>!t)) return '';
    // Only checked-in names and ids appear here. No upstream data or request inputs.
    const links = tools.map(tool => `<li><a href="/playbooks?tool=${tool.id}">${tool.name}</a></li>`).join('');
    return `<li class="feat framed" data-r>
      <div class="frame-heading"><h3 class="fh-t">${desk.name}</h3><span class="mono-label">0${i+1}</span></div>
      <div class="feat-in"><p class="pu-lead">${desk.question}</p><p>${desk.intro}</p>
        <ul class="pu-pbs" aria-label="${desk.name} Playbooks">${links}</ul>
      </div></li>`;
  }).join('');
}
