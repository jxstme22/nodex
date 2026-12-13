import { CATALOG_MODE, OFFERED_TOOLS } from './registry.mjs';

const SYNONYMS = new Map([
  ['risk', ['security', 'honeypot', 'authority', 'holders']],
  ['due diligence', ['token', 'security', 'holders', 'liquidity', 'price']],
  ['research', ['token', 'security', 'holders', 'liquidity', 'price']],
  ['investigate', ['token', 'security', 'holders', 'liquidity']],
  ['dex', ['pools', 'liquidity', 'volume']],
  ['trading', ['trades', 'volume', 'price']],
  ['market', ['price', 'market cap', 'volume']],
  ['new', ['discovery', 'search', 'pools']],
  ['find', ['search', 'discovery', 'token']],
  ['scan', ['top', 'pools', 'network']],
  ['sol', ['solana', 'network']],
  ['why it moved', ['move', 'pool', 'evidence', 'swaps']],
  ['quote check', ['quote', 'swap', 'reference', 'gap']],
  ['survival', ['cohort', 'launchpad', 'retained', 'reserves']],
  ['depeg', ['stablecoin', 'peg']],
  ['stable', ['stablecoin', 'peg']],
  ['apy', ['yield', 'lend', 'earn']],
  ['interest', ['yield', 'lend', 'earn']],
  ['lock', ['lp', 'burn', 'locked']],
  ['stale', ['price', 'trust', 'spread']],
  ['pumped', ['price move', 'why it moved', 'pump']],
  ['dumped', ['price move', 'why it moved', 'dump']],
  ['buy', ['trade']],
  ['buying', ['buy', 'trade']],
  ['sell', ['exit']],
  ['selling', ['sell', 'exit']],
  ['send', ['transfer', 'recipient']],
  ['sending', ['send', 'transfer', 'recipient']],
  ['sign', ['transaction', 'preflight']],
  ['drainer', ['approval', 'simulate', 'transaction']],
  ['approvals', ['approval', 'delegate']],
  ['staking', ['lst', 'stake', 'liquid']],
  ['watchlist', ['batch']],
  ['trench', ['new', 'pools', 'launch', 'scout', 'triage']],
  ['trenching', ['new', 'pools', 'launch', 'scout', 'triage']],
  ['new launches', ['new', 'pools', 'launch', 'scout']],
  ['new pairs', ['new', 'pools', 'launch', 'scout']],
  ['portfolio', ['wallet', 'batch']],
  ['guardrail', ['guard', 'allow', 'deny']],
  ['guardrails', ['guard', 'allow', 'deny']],
  ['firewall', ['guard', 'allow', 'deny']],
]);

const STOPWORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'by', 'for', 'from', 'i', 'in', 'into', 'is', 'it', 'me', 'of', 'on', 'or', 'the', 'to', 'with', 'show', 'get', 'give', 'please']);
const DISCOVERY_LIMIT = 20;
const PLAYBOOK_LIMIT = 3;

// Match a question before counting shared words such as "wallet" or "pool".
// Follow-up questions and comparisons come before their subjects. For example,
// copying an LP wallet after a delay needs a timing check, not just its history.
const question = text => text.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

function playbookIntent(q) {
  const pools = /\b(?:dlmm|meteora|lp|lping|liquidity|pools?|bins?)\b/.test(q);
  const fees = /\b(?:fees?|earned|earning|earnings|yield|apr|apy)\b/.test(q);
  if (/\b(?:what(?:s| has)? changed|changes? since|since (?:my |our |the )?(?:previous|last) (?:time|run|check|look|scan)|compare (?:to |with )?(?:my |the )?(?:last|previous) run|rerun and compare)\b/.test(q)) return 'what_changed';
  if (/\b(?:copy(?:ing|trade|trading)?|copied|mirror(?:ing)?|keep up|follow(?:ed|ing)?|exposure)\b/.test(q)
    && /\b(?:late|lag|delay|seconds?|time|enough|fast|trade|trading|copytrade|copytrading|wallet|trader|lp|position)\b/.test(q)) return 'keep_up';
  if (pools && /\b(?:buy(?:ing)?|trade|trading|spot|pass|sit out|keep sol)\b/.test(q)
    && /\b(?:or|vs|versus|instead|better|compare)\b/.test(q) && !/\b(?:bid ask|curve|narrow|wide)\b/.test(q)) return 'trade_or_lp';
  if ((pools || fees) && /\b(?:hold(?:ing)?|hodl(?:ing)?|impermanent loss|il|inventory drift|outperform|cover (?:my |the )?losses)\b/.test(q)) return 'fees_vs_hold';
  if (/\b(?:out of range|outside (?:my |the )?range|recenter|reset (?:my |the )?range|reset or wait)\b/.test(q)
    || pools && /\b(?:rebalance|reset|withdraw|wait|move my range)\b/.test(q) && /\b(?:should|cost|would|worth|or|now)\b/.test(q)) return 'reset_or_wait';
  if (/\b(?:compare ranges|liquidity ranges?|range width|bid ask|single sided|bin range)\b/.test(q)
    || /\b(?:ranges?|bins?|widths?)\b/.test(q) && /\b(?:choose|compare|wide|narrow|tight|wider|best|curve|set|many)\b/.test(q)) return 'compare_ranges';
  if (pools && /\b(?:history|session|replay|reopen(?:ed)?|leave|left|rebalanced|closed|deposits?|withdrawals?|claimed|positions?|shift(?:ed)?)\b/.test(q)
    || /\bwallet\b/.test(q) && /\b(?:positions|lp activity)\b/.test(q)) return 'lp_session';
  if (/\b(?:second wave|rebound(?:ing)?|bounce(?:s|d)? back|buying again|renewed buying|drawing buyers|dip buyers)\b/.test(q)
    || /\b(?:buyers?|buying|volume)\b/.test(q) && /\b(?:back|return(?:ed|ing)?|after|again|recovery|picked up)\b/.test(q)) return 'second_wave';
  if (/\b(?:still in|still hold(?:s|ing)?|still own|sold out|cashed out|dump their|who sold)\b/.test(q)
    || /\b(?:creator|dev|early buyers?|snipers?|whales?|insiders?)\b/.test(q) && /\b(?:holding|sold|sell|left|exit(?:ed)?|dump(?:ed)?|stay(?:ed)?)\b/.test(q)) return 'still_in';
  if (/\b(?:replay (?:my |this |the )?(?:trade|swap)|trade history|failed fees|jito tips?|after (?:my |the |a )?(?:trade|swap)|trading costs?|moved in my wallet|my (?:buy|sell|entry|exit) price)\b/.test(q)
    || /\b(?:trade|swap|sold|bought)\b/.test(q) && /\b(?:reconcile|spent|paid|signature|lost|charged|balance)\b/.test(q)) return 'replay_trade';
  if (/\b(?:price my exit|scale out|exit ladder|partial exit|sell ladder|quarter half)\b/.test(q)
    || /\b(?:sell(?:ing)?|exit|dump|trim|cash out)\b/.test(q) && /\b(?:quarter|half|all|bag|chunk|part|25|50|100|slippage|proceeds|how much sol|what would i get)\b/.test(q)) return 'price_exit';
  if (/\b(?:telegram|discord|pump fun coin|tip|ticker|lookalikes?|am i (?:too )?late|check (?:this |a |the )?call|called this|token call|kol|shill)\b/.test(q)) return 'check_call';
  if (/\b(?:meteora|dlmm|where (?:can|should) i lp|fee paying pools?|two way trading)\b/.test(q)
    || pools && fees && /\b(?:find|scan|active|earning|best|pay(?:ing)?|farm(?:ing)?|generat(?:e|ing))\b/.test(q)) return 'fee_pools';

  // Preserve common routes when newer Playbooks also mention these subjects.
  if (/\b(?:candles?|candlesticks?|outlook|15m|1h|4h|1d|rsi|trend and levels)\b/.test(q)) return 'market_outlook';
  if (/\b(?:watchlist|batch token safety)\b/.test(q)) return 'token_safety_batch';
  if (/\b(?:peg|depeg|depegged)\b/.test(q)) return 'peg_health';
  if (/\b(?:can i (?:exit|sell)|exit liquidity|sale route)\b/.test(q)) return 'exit_check';
  if (/\b(?:wallet health|wallet safety|risky approvals|wallet)\b/.test(q) && !/\b(?:transaction|sign|send|transfer|swap|trade|token)\b/.test(q)) return 'wallet_health';
  if (/\b(?:token safety|rug|honeypot|token safe)\b/.test(q)) return 'token_safety';
  if (/\b(?:before buying|pre trade|before (?:a |i )?swap|swap as quoted)\b/.test(q)) return 'pre_trade_check';
  if (/\b(?:trenching|new (?:token )?launches|new pairs)\b/.test(q)) return 'launch_triage';
}

export function isPoolScoutQuery(query) {
  return /\b(?:pool scout|(?:new|recent|fresh|latest|recently created)\s+(?:\w+\s+){0,3}pools?|(?:find|scan|screen|scout|discover)\b[^.!?]{0,48}\bpools?)\b/i.test(query);
}

function tokenize(text) {
  const normalized = text.toLowerCase().replace(/[^a-z0-9_]+/g, ' ').trim();
  const words = new Set(normalized.split(' '));
  for (const [term, related] of SYNONYMS) {
    if (term.includes(' ') ? ` ${normalized} `.includes(` ${term} `) : words.has(term)) {
      for (const word of related.flatMap((phrase) => phrase.split(' '))) words.add(word);
    }
  }
  return [...words].filter((word) => /^[a-z].+/.test(word) && !STOPWORDS.has(word));
}

export function discoverTools(query, network) {
  const terms = tokenize(query || '');
  const q = question(query || '');
  const intent = !network || network === 'solana' ? playbookIntent(q) : undefined;
  const results = OFFERED_TOOLS.map((tool) => {
    const searchable = new Set(`${tool.name} ${tool.description} ${tool.tags.join(' ')}`.toLowerCase().split(/[^a-z0-9_]+/));
    const uniqueMatches = terms.filter((term) => searchable.has(term) || searchable.has(`${term}s`) || (term.endsWith('s') && searchable.has(term.slice(0, -1))));
    const exact = q && (question(tool.name) === q || question(tool.id) === q ||
      (tool.kind === 'playbook' && question(tool.id.split('.').at(-1)) === q));
    const bonus = exact ? 2 : intent && tool.id === 'pb.solana.' + intent ? 1 : 0;
    const score = uniqueMatches.length + bonus * (terms.length + 1);
    return {
      toolId: tool.id,
      kind: tool.kind,
      class: tool.class,
      ...(tool.answeredBy && { answeredBy: tool.answeredBy }),
      ...(tool.supersededBy && { supersededBy: tool.supersededBy }),
      provider: tool.provider,
      version: tool.version,
      maxProviderCalls: tool.maxProviderCalls,
      ...(tool.sourceProviders && { sourceProviders: tool.sourceProviders }),
      ...(tool.requiredSourceProviders && { requiredSourceProviders: tool.requiredSourceProviders }),
      ...(tool.sourceSelection && { sourceSelection: true }),
      ...(tool.requiredCapability && { requiredCapability: tool.requiredCapability }),
      name: tool.name,
      description: tool.description,
      score,
      matchedTerms: uniqueMatches,
      reason: bonus ? `Matches ${tool.name}.` : score ? `Matches ${uniqueMatches.slice(0, 4).join(', ')}.` : 'Available as a general-purpose crypto data tool.',
      endpoint: tool.endpoint,
      docsUrl: tool.docsUrl,
      ...(network ? { network } : {}),
    };
  }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  const isDueDiligence = /\b(?:due diligence|research|investigate|risk|security|holders?)\b/i.test(query || '');
  const isPoolDiscovery = (!network || network === 'solana') && isPoolScoutQuery(query || '');
  const isProfile = (!network || network === 'solana') && /\b(?:cross[ -]?check|reconcile|token profile)\b/i.test(query || '');
  return {
    query,
    results: results.filter((item) => item.score > 0 && item.kind !== 'playbook').slice(0, DISCOVERY_LIMIT),
    playbooks: results.filter((item) => item.score > 0 && item.kind === 'playbook').slice(0, CATALOG_MODE === 'playbooks' ? 5 : PLAYBOOK_LIMIT),
    // The research workflows are not part of a Playbooks-only (V1) catalog.
    suggestedWorkflow: CATALOG_MODE === 'playbooks' ? null : isPoolDiscovery
      ? 'solana_pool_scout'
      : isProfile ? 'solana_token_profile' : isDueDiligence ? 'token_due_diligence' : null,
    discoveryMode: 'keyword-and-synonym-ranking',
  };
}
