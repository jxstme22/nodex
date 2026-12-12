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
  ['portfolio', ['wallet', 'batch']],
  ['guardrail', ['guard', 'allow', 'deny']],
  ['guardrails', ['guard', 'allow', 'deny']],
  ['firewall', ['guard', 'allow', 'deny']],
]);

const STOPWORDS = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'by', 'for', 'from', 'i', 'in', 'into', 'is', 'it', 'me', 'of', 'on', 'or', 'the', 'to', 'with', 'show', 'get', 'give', 'please']);
const DISCOVERY_LIMIT = 20;
const PLAYBOOK_LIMIT = 3;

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
  const results = OFFERED_TOOLS.map((tool) => {
    const searchable = new Set(`${tool.name} ${tool.description} ${tool.tags.join(' ')}`.toLowerCase().split(/[^a-z0-9_]+/));
    const uniqueMatches = terms.filter((term) => searchable.has(term) || searchable.has(`${term}s`) || (term.endsWith('s') && searchable.has(term.slice(0, -1))));
    const score = uniqueMatches.length;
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
      reason: score ? `Matches ${uniqueMatches.slice(0, 4).join(', ')}.` : 'Available as a general-purpose crypto data tool.',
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
