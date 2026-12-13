import { bindToolPreview, forPlaybookShelf, matchesCatalogTool, providerMarks, renderToolCards, renderToolFilters, toolCatalogIcon, toolNotes } from './tool-catalog.js';

const tasks = {
  scout: 'Find Solana pools from the last 24 hours with at least $50,000 liquidity, then investigate the most active.',
  review: 'Review Solana mint So11111111111111111111111111111111111111112 for liquidity and holder concentration.',
  profile: 'Cross-check mint So11111111111111111111111111111111111111112 using CoinGecko and finalized Solana RPC data.',
};

const $ = (id) => document.getElementById(id);
const labels = { token_due_diligence: 'Token due diligence', solana_pool_scout: 'Solana pool scout', solana_token_profile: 'Solana token profile' };
const compactUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2 });
const decimal = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8 });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function link(text, url) {
  const node = element('a', text);
  if (url?.startsWith('https://') || url?.startsWith('#')) node.href = url;
  return node;
}

function jsonDetails(name, data) {
  const details = element('details');
  details.append(element('summary', name), element('pre', JSON.stringify(data, null, 2)));
  return details;
}

function dataAttribution() {
  const credit = element('p', undefined, 'tool-description');
  credit.append(link('Data by CoinGecko API', 'https://www.coingecko.com/en/api/'));
  return credit;
}

let accountSession;
let isManaged = false;
let isPrepaid = false;
let accountMode = false;
const playbookShelf = location.pathname === '/playbooks';
const customerRoutes = /^\/v1\/(?:execute|research|workflows|usage|balance|quotes|runs)(?:[/?]|$)/;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 });
const microsAsUsd = (micros) => usd.format(micros / 1_000_000);

async function api(path, input, session = accountSession, idempotencyKey) {
  const headers = { 'X-TracePier-Client': 'dashboard' };
  if (input !== undefined) headers['Content-Type'] = 'application/json';
  if (session?.id && customerRoutes.test(path)) headers['X-TracePier-Account'] = session.id;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const response = await fetch(path, {
    headers,
    method: input === undefined ? 'GET' : 'POST',
    redirect: 'error',
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  const data = await response.json();
  if (!response.ok && !data.status && !data.run) {
    const error = new Error(data.error?.message ?? `Request failed (HTTP ${response.status}).`);
    error.code = data.error?.code;
    if (session?.id && session === accountSession && (response.status === 401 || error.code === 'DASHBOARD_ACCOUNT_CHANGED')) {
      accountSession = undefined;
      renderGateway();
    }
    throw error;
  }
  return data;
}

function renderGateway() {
  $('gateway-access').hidden = !isManaged || (accountMode && (!accountSession || playbookShelf));
  $('gateway-operator').hidden = !isManaged || accountMode;
  $('gateway-session').hidden = !accountSession;
}

async function refreshUsage() {
  const session = accountSession;
  if (!session || playbookShelf) return;
  if (!isPrepaid) {
    $('gateway-usage').textContent = 'Paid tools will be available when pricing is configured';
    return;
  }
  try {
    const [usage, balance] = await Promise.all([api('/v1/usage', undefined, session), api('/v1/balance', undefined, session)]);
    if (session !== accountSession) return;
    const quota = `${decimal.format(usage.used)} of ${decimal.format(usage.limit)} provider calls this month`;
    $('gateway-usage').textContent = `${microsAsUsd(balance.availableMicros)} available · ${quota}`;
  } catch {
    if (session === accountSession) $('gateway-usage').textContent = 'Balance and usage unavailable';
  }
}

function setStatus(node, label, state = label) {
  node.textContent = label;
  node.dataset.state = state;
}

const query = $('query');
const presets = [...document.querySelectorAll('[data-task]')];
query.value = tasks.scout;
for (const preset of presets) {
  preset.addEventListener('click', () => {
    query.value = tasks[preset.dataset.task];
    for (const button of presets) button.setAttribute('aria-pressed', String(button === preset));
    query.focus();
  });
}
query.addEventListener('input', () => {
  for (const button of presets) button.setAttribute('aria-pressed', String(tasks[button.dataset.task] === query.value));
  $('research-error').hidden = true;
  query.removeAttribute('aria-invalid');
  query.removeAttribute('aria-errormessage');
});

function renderSteps(steps) {
  const trace = element('ol', undefined, 'trace');
  for (const step of steps) {
    const row = element('li');
    const heading = element('div');
    const status = element('span', undefined, 'status');
    setStatus(status, step.status);
    heading.append(element('strong', labels[step.workflow] ?? step.workflow), status);
    row.append(heading, element('p', step.reason));
    trace.append(row);
  }
  return trace;
}

function claimValue(claim) {
  if (claim.unit === 'USD') return `$${decimal.format(claim.value)}`;
  if (claim.unit === '%') return `${decimal.format(claim.value)}%`;
  if (claim.unit === 'transactions') return decimal.format(claim.value);
  if (claim.metric.endsWith('creation time')) return new Date(claim.value).toLocaleString();
  return String(claim.value);
}

function renderReport(report) {
  const results = $('results');
  results.replaceChildren(renderSteps(report.steps));
  const evidenceAnchors = new Map(report.evidence.map((source, index) => [source.id, `source-${index + 1}`]));
  if (report.selectedPool) {
    const selection = element('section', undefined, 'result-section');
    selection.append(element('h3', 'Selected base mint'), link(report.selectedPool.tokenAddress, `https://www.geckoterminal.com/solana/tokens/${report.selectedPool.tokenAddress}`));
    results.append(selection);
  }
  const scout = report.results.scout;
  if (scout && scout.status !== 'failed') {
    const candidates = element('section', undefined, 'result-section');
    candidates.append(element('h3', 'Pool sample'));
    if (scout.candidates.length) {
      const list = element('ul', undefined, 'trace');
      for (const pool of scout.candidates) {
        const item = element('li');
        const heading = element('div');
        heading.append(link(pool.name ?? pool.address, `https://www.geckoterminal.com/solana/pools/${pool.address}`), element('span', compactUsd.format(pool.liquidityUsd)));
        item.append(heading, element('p', `${pool.dex ?? 'Unknown DEX'} · ${decimal.format(pool.ageHours)}h old · ${pool.transactions24h === null ? 'Activity unavailable' : `${decimal.format(pool.transactions24h)} transactions in 24h`}`));
        list.append(item);
      }
      candidates.append(list);
    } else {
      candidates.append(element('p', 'No pools matched. Try a longer lookback or a lower liquidity floor.'));
    }
    results.append(candidates);
  }

  if (report.claims.length) {
    const findings = element('section', undefined, 'result-section');
    const claims = element('dl', undefined, 'claims');
    for (const claim of report.claims) {
      const card = element('div');
      card.append(element('dt', claim.metric), element('dd', claimValue(claim)));
      for (const id of claim.evidenceIds) card.append(link('View evidence', `#${evidenceAnchors.get(id)}`));
      claims.append(card);
    }
    findings.append(element('h3', 'Findings'), claims);
    results.append(findings);
  }

  if (report.results.profile?.crossChecks.length) {
    const crossChecks = element('section', undefined, 'result-section');
    const list = element('ul', undefined, 'trace');
    for (const check of report.results.profile.crossChecks) {
      const row = element('li');
      const field = check.field === 'mintAuthority' ? 'Mint authority' : 'Freeze authority';
      row.append(element('strong', `${field} · ${check.status}`));
      row.append(element('p', `Solana RPC: ${check.solana ?? 'unavailable'} · CoinGecko: ${check.coingecko ?? 'unavailable'}`));
      list.append(row);
    }
    crossChecks.append(element('h3', 'Source comparison'), list);
    results.append(crossChecks);
  }

  const citations = element('section', undefined, 'result-section');
  const sources = element('ul', undefined, 'source-list');
  for (const source of report.evidence) {
    const item = element('li');
    item.id = evidenceAnchors.get(source.id);
    const row = element('div');
    const status = element('span', undefined, 'status');
    setStatus(status, source.status);
    row.append(element('code', source.toolId), status);
    item.append(row);
    if (source.message) item.append(element('p', source.message));
    if (source.fetchedAt) item.append(element('p', `${new Date(source.fetchedAt).toLocaleString()} · ${source.latencyMs} ms`));
    if (source.requestId) item.append(element('code', source.requestId));
    if (source.sourceUrl) {
      const links = element('div');
      if (source.provider === 'solana') links.append(link('Solana Explorer', source.sourceUrl));
      else links.append(link('API request', source.sourceUrl), link('Public reference', source.referenceUrl));
      item.append(links);
    }
    sources.append(item);
  }
  citations.append(element('h3', 'Source coverage'), sources, jsonDetails('Full research report', report));
  results.append(citations);
  if (report.evidence.some((source) => source.source === 'CoinGecko' && source.status === 'success')) results.append(dataAttribution());
}

$('research-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.submitter ?? $('research-form').querySelector('button[type="submit"]');
  const results = $('results');
  const error = $('research-error');
  error.hidden = true;
  if (isManaged && !accountSession) {
    error.textContent = accountMode ? 'Sign in to run this task.' : 'Use an authenticated REST or MCP client to run this task.';
    error.hidden = false;
    document.querySelector(accountMode ? '.site-head-action' : '#gateway-operator a').focus();
    return;
  }
  button.disabled = true;
  results.setAttribute('aria-busy', 'true');
  setStatus($('run-status'), 'Running');
  results.replaceChildren(element('p', 'Retrieving and checking sources…', 'empty'), element('div', undefined, 'skeleton'));
  try {
    const report = await api('/v1/research', { query: query.value });
    renderReport(report);
    setStatus($('run-status'), report.status);
    if (report.evidence.some((source) => source.error === 'COINGECKO_API_KEY_MISSING')) {
      error.textContent = 'Set CG_API_KEY in the local .env file, restart TracePier, and run the task again.';
      error.hidden = false;
    }
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
    query.setAttribute('aria-invalid', 'true');
    query.setAttribute('aria-errormessage', error.id);
    setStatus($('run-status'), 'Failed', 'failed');
    results.replaceChildren(element('p', 'Update the task and run it again.', 'empty'));
  } finally {
    results.setAttribute('aria-busy', 'false');
    button.disabled = false;
    await refreshUsage();
  }
});

let activeTool;
let listLoaded = false;
let latestInspection = 0;
let categories = [];
let catalog = [];
let matches = [];
let activeCategory = null;
let catalogRequest = 0;
const categoryLabel = (id) => categories.find((category) => category.id === id)?.name ?? 'Tools';
const providerLabels = { tracepier: 'TracePier', cryptonode: 'TracePier', coingecko: 'CoinGecko', solana: 'Solana RPC', jupiter: 'Jupiter', raydium: 'Raydium' };
// Source collections hold one-provider tools. Computed tools are TracePier math that returns data, not a verdict.
const collections = {
  coingecko: ['CoinGecko', 'Compare prices, historical charts, token categories, and liquidity across markets.', 'market'],
  solana: ['Solana RPC', 'Inspect balances, token accounts, and finalized activity directly on Solana.', ''],
  jupiter: ['Jupiter', 'Read Jupiter prices and Jupiter Lend markets.', ''],
  raydium: ['Raydium', 'List Raydium pools for a token with TVL, volume, and LP burn.', ''],
  tracepier: ['Computed by TracePier', 'TracePier math over one or more sources. Returns data, not a verdict.', 'combined'],
};
const shelf = location.pathname === '/playbooks' || (location.pathname === '/console' && new URLSearchParams(location.search).get('tool')?.startsWith('pb.')) ? 'playbook' : 'tool';
let desks = false;
const shelfCopy = {
  tool: {
    title: 'Research skills', noun: ['skill', 'skills'], search: 'Search prices, pools, and wallet activity',
    intro: 'Research skills computed by TracePier from live sources. Each returns data with its sources, not a verdict. Check the price and availability of each one.',
    other: ['Want one cross-checked answer instead? ', 'Browse Playbooks', '/playbooks'],
  },
  playbook: {
    title: 'Playbooks', noun: ['Playbook', 'Playbooks'], search: 'Search tokens, wallets and pools',
    intro: 'Check a token tip, follow a wallet or compare the fees you earned with holding your coins. Each answer shows where the sources agree and what’s missing.',
    other: ['', '', ''],
  },
}[shelf];
const countLabel = (count) => `${count} ${count === 1 ? shelfCopy.noun[0] : shelfCopy.noun[1]}`;
// Older links filtered the tools page to the Playbooks category.
{
  const legacy = new URLSearchParams(location.search);
  if (shelf === 'tool' && legacy.get('category') === 'playbooks') {
    legacy.delete('category');
    legacy.delete('view');
    location.replace(`/playbooks${legacy.size ? `?${legacy}` : ''}`);
  }
}

function catalogUrl(changes) {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries(changes)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  return url;
}

const toolLogin = (toolId) => `/login?${new URLSearchParams({ tool: toolId })}`;
const preview = bindToolPreview();
const isPlayground = location.pathname === '/console' && new URLSearchParams(location.search).get('run') === '1';

async function inspect(toolId, { focus = false } = {}) {
  const sequence = ++latestInspection;
  activeTool = toolId;
  if (!isPlayground) {
    preview.show({ name: 'Tool details', description: 'Loading tool…' });
    try {
      const { tool } = await api(`/v1/tools/${encodeURIComponent(toolId)}`);
      if (sequence !== latestInspection || !preview.dialog.open) return;
      let action;
      if (tool.access !== 'unavailable') {
        const runnable = !isManaged || accountSession;
        const runUrl = `/console?${new URLSearchParams({ tool: toolId, run: '1' })}`;
        action = workspaceAction(runnable ? `Try this ${tool.kind === 'playbook' ? 'Playbook' : 'tool'}` : accountMode ? 'Sign in to use' : 'Connect your tools',
          runnable ? runUrl : accountMode ? toolLogin(toolId) : '/SKILL.md');
      }
      preview.show(tool, action, toolNotes(tool, catalog));
    } catch (failure) {
      if (sequence === latestInspection && preview.dialog.open) preview.show({ name: 'Tool unavailable', description: failure.message });
    }
    return;
  }
  const detail = $('detail');
  detail.closest('.tool-detail').hidden = false;
  $('detail-title').textContent = 'Tool details';
  detail.replaceChildren(element('p', 'Loading tool…', 'empty'));
  if (focus) $('detail-title').focus();
  try {
    const { tool } = await api(`/v1/tools/${encodeURIComponent(toolId)}`);
    if (sequence !== latestInspection) return;
    $('detail-title').textContent = tool.name;
    const form = element('form');
    const label = element('label', 'Arguments (JSON)');
    label.htmlFor = 'arguments';
    const input = element('textarea', undefined, 'json-input');
    input.id = 'arguments';
    input.rows = 5;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.required = true;
    const properties = tool.inputSchema.properties;
    const defaults = Object.fromEntries(Object.entries(properties ?? {}).flatMap(([name, schema]) => {
      if ('default' in schema) return [[name, schema.default]];
      return tool.required.includes(name) ? [[name, schema.type === 'array' ? [] : '']] : [];
    }));
    input.value = JSON.stringify(tool.examples?.[0]?.playbookId ? tool.examples[0] : tool.examples?.[0]?.arguments ?? tool.examples?.[0]?.input ?? tool.examples?.[0] ?? defaults, null, 2);
    const action = element('div', undefined, 'form-footer');
    const canRun = tool.access !== 'unavailable' && (!isPrepaid || Boolean(tool.pricing));
    const button = element('button', isPrepaid ? 'Get quote' : 'Run tool', 'primary');
    button.type = 'submit';
    button.disabled = !canRun;
    const copy = element('button', 'Copy cURL', 'secondary');
    copy.type = 'button';
    const canRunInBrowser = !isManaged || Boolean(accountSession);
    if (canRunInBrowser) action.append(button);
    else if (accountMode && canRun) action.append(workspaceAction('Sign in to run', toolLogin(toolId)));
    else if (canRun) action.append(workspaceAction('View API setup', '/agent-guide'));
    action.append(copy);
    const output = element('div');
    output.setAttribute('aria-live', 'polite');
    form.append(label, input, action, output);
    function readArguments() {
      let args;
      try { args = JSON.parse(input.value); } catch { throw new Error('Enter valid JSON arguments.'); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Arguments must be a JSON object.');
      return args;
    }
    copy.addEventListener('click', async () => {
      try {
        const args = readArguments();
        const path = isPrepaid ? '/v1/quotes' : '/v1/execute';
        const auth = isManaged ? ` -H "Authorization: Bearer $TRACEPIER_API_KEY"` : '';
        const escapeSingle = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
        const payload = { toolId, arguments: args };
        if (isPrepaid && tool.pricing) payload.maxCostMicros = tool.pricing.maxCostMicros;
        const command = `curl ${escapeSingle(location.origin + path)}${auth} -H 'content-type: application/json' -d ${escapeSingle(JSON.stringify(payload))}`;
        await navigator.clipboard.writeText(command);
        copy.textContent = 'Copied';
      } catch (failure) {
        output.replaceChildren(element('p', failure.message, 'error'));
      }
    });
    let pending;
    const resetQuote = () => {
      pending = undefined;
      if (isPrepaid) button.textContent = 'Get quote';
    };
    input.addEventListener('input', () => {
      resetQuote();
      output.replaceChildren();
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!canRun || !canRunInBrowser) return;
      button.disabled = true;
      input.readOnly = true;
      output.textContent = isPrepaid && !pending ? 'Getting quote…' : 'Running tool…';
      try {
        const session = accountSession;
        if (isManaged && !session) {
          throw new Error('Sign in to run this tool.');
        }
        const args = readArguments();
        if (isPrepaid && pending?.session !== session) resetQuote();
        if (isPrepaid && !pending) {
          const { quote } = await api('/v1/quotes', { toolId, arguments: args, maxCostMicros: tool.pricing.maxCostMicros }, session);
          if (session !== accountSession) return;
          pending = { quote, session, idempotencyKey: crypto.randomUUID() };
          button.textContent = `Run for up to ${microsAsUsd(quote.maxCostMicros)}`;
          output.replaceChildren(element('p', `${quote.maxProviderCalls} provider call limit · Quote expires at ${new Date(quote.expiresAt).toLocaleTimeString()}.`, 'tool-description'));
          return;
        }
        const result = isPrepaid
          ? await api('/v1/runs', { quoteId: pending.quote.id, arguments: args }, session, pending.idempotencyKey)
          : await api('/v1/execute', { toolId, arguments: args }, session);
        if (isManaged && session !== accountSession) return;
        if (result.run?.status === 'running') {
          output.replaceChildren(element('p', `Run ${result.run.id} is in progress. Click “Check run” to retrieve its receipt.`, 'tool-description'));
          button.textContent = 'Check run';
          return;
        }
        resetQuote();
        const response = jsonDetails(isPrepaid ? 'Run receipt and data' : 'Tool response', result);
        response.open = true;
        output.replaceChildren(response);
        if (result.run) {
          output.prepend(element('p', `${microsAsUsd(result.run.billing.chargedMicros)} charged · ${result.run.usage.attemptedProviderCalls} provider calls · ${result.run.status}`, 'tool-description'));
        }
        const execution = result.run?.result ?? result;
        if (execution.meta?.provider === 'coingecko' || execution.data?.attribution || execution.meta?.attribution) {
          output.append(dataAttribution());
        }
      } catch (failure) {
        if (failure.code === 'QUOTE_EXPIRED' || failure.code === 'QUOTE_CONSUMED') resetQuote();
        output.replaceChildren(element('p', failure.message, 'error'));
        if (accountMode && !accountSession) {
          output.append(workspaceAction('Sign in to run', toolLogin(toolId)));
        } else if (accountMode && failure.code === 'INTEGRATION_KEY_REQUIRED') {
          output.append(workspaceAction('Create API key', '/dashboard#keys'));
        } else if (accountMode && ['INSUFFICIENT_BALANCE', 'TOPUP_REQUIRED'].includes(failure.code)) {
          output.append(workspaceAction('Open wallet', '/dashboard#wallet'));
        }
      } finally {
        input.readOnly = false;
        button.disabled = false;
        await refreshUsage();
      }
    });
    const header = element('div');
    const providers = (tool.sourceProviders ?? [tool.provider]).map((id) => providerLabels[id] ?? id).join(' + ');
    header.append(element('code', tool.id), element('p', tool.description, 'tool-description'), ...toolNotes(tool, catalog));
    header.append(element('p', `${providers} · Up to ${tool.maxProviderCalls} provider ${tool.maxProviderCalls === 1 ? 'call' : 'calls'}`, 'tool-description'));
    if (tool.pricing) header.append(element('p', `${microsAsUsd(tool.pricing.maxCostMicros)} per fulfilled run`, 'tool-description'));
    if (tool.docsUrl) header.append(link('Provider documentation', tool.docsUrl));
    if (tool.access === 'partial') header.append(element('p', 'Some sources are unavailable on the current server.', 'tool-description'));
    if (tool.access === 'unavailable') {
      const note = accountMode && !isPrepaid
        ? 'Tool runs will be available once prepaid billing is configured.'
        : 'This tool is unavailable on the current server.';
      header.append(element('p', note, 'tool-description'));
    }
    detail.replaceChildren(header, jsonDetails('Input schema', tool.inputSchema), form);
  } catch (failure) {
    if (sequence === latestInspection) detail.replaceChildren(element('p', failure.message, 'error'));
  }
}

function workspaceAction(title, href) {
  const action = element('a', title, 'button secondary');
  action.href = href;
  return action;
}

function renderCollection(provider, tools, category) {
  const [name, description, tone] = collections[provider];
  const card = element('a', undefined, 'tool-catalog-card framed');
  card.href = catalogUrl({ provider, category, tool: null });
  card.dataset.collection = provider;
  const heading = element('span', undefined, 'tool-catalog-card-heading');
  const icon = element('span', undefined, 'tool-catalog-card-icon');
  icon.dataset.tone = tone;
  icon.append(providerMarks([provider]));
  heading.append(icon, element('strong', name, 'tool-catalog-card-name'));
  const meta = element('span', undefined, 'tool-catalog-card-meta');
  meta.append(element('span', countLabel(tools.length), 'tool-catalog-provider'),
    element('span', 'Browse collection', 'collection-action'));
  card.append(heading, element('span', description, 'tool-catalog-card-description'), meta);
  return card;
}

function renderCatalog() {
  const list = $('tool-list');
  const parameters = new URLSearchParams(location.search);
  const provider = parameters.get('provider');
  const searching = Boolean($('search').value.trim());
  const inCollection = shelf === 'tool' && Boolean(provider && Object.hasOwn(collections, provider));
  // Superseded entries keep working but only appear when searched for.
  const shelved = matches.filter((tool) => tool.kind === shelf && (searching || !tool.supersededBy));
  // Collections group skills by source. With one source left there is nothing to group, so list the skills.
  const grouped = Object.keys(collections).filter((key) => shelved.some((tool) => tool.provider === key)).length > 1;
  const showTools = shelf === 'playbook' || !grouped || inCollection || parameters.get('view') === 'tools' || searching;
  const scoped = inCollection ? shelved.filter((tool) => tool.provider === provider) : shelved;
  const items = activeCategory ? scoped.filter(({ category }) => category === activeCategory) : scoped;
  const shelfCategories = categories.filter(({ id }) => shelved.some((tool) => tool.category === id));
  const single = shelf === 'playbook' && !desks;
  $('catalog-filters').hidden = single;
  $('catalog-filters').parentElement.classList.toggle('single-column', single);
  if (!single) renderToolFilters($('catalog-filters'), desks ? categories : shelfCategories, scoped, activeCategory, selectCategory, desks ? 'All Playbooks' : 'All skills');
  $('tools-title').textContent = shelf === 'playbook' ? (activeCategory ? categoryLabel(activeCategory) : 'All Playbooks') : inCollection ? collections[provider][0] : activeCategory ? categoryLabel(activeCategory) : showTools ? 'All skills' : 'Collections';
  $('tool-count').textContent = countLabel(items.length);
  const toggle = $('catalog-toggle');
  toggle.hidden = shelf === 'playbook' || !grouped;
  toggle.textContent = showTools ? 'Browse collections' : 'View all skills';
  toggle.href = catalogUrl({ provider: null, view: showTools ? null : 'tools', q: null, tool: null });
  if (!items.length) {
    list.replaceChildren(element('p', `No matching ${shelfCopy.noun[1]}. Change the category or try another search.`, 'empty'));
  } else if (showTools) {
    renderToolCards(list, items, { href: (tool) => catalogUrl({ tool: tool.id ?? tool.toolId }) });
  } else {
    const cards = Object.keys(collections).flatMap((key) => {
      const tools = items.filter((tool) => tool.provider === key);
      return tools.length ? [renderCollection(key, tools, activeCategory)] : [];
    });
    list.replaceChildren(...cards);
  }
}

function selectCategory(category) {
  activeCategory = category || null;
  history.pushState(null, '', catalogUrl({ category: activeCategory, tool: null }));
  renderCatalog();
}

function closeInspection(focus = false) {
  const former = activeTool;
  latestInspection++;
  activeTool = undefined;
  preview.close();
  $('detail').closest('.tool-detail').hidden = true;
  if (!focus) return;
  const choice = [...$('tool-list').querySelectorAll('[data-tool-id]')].find((item) => item.dataset.toolId === former);
  (choice ?? $('search')).focus();
}

function returnToTools() {
  if (isPlayground) {
    location.assign(`/${activeTool.startsWith('pb.') ? 'playbooks' : 'tools'}?${new URLSearchParams({ tool: activeTool })}`);
    return;
  }
  if (history.state?.openedCatalogTool) {
    history.back();
    return;
  }
  history.replaceState(null, '', catalogUrl({ tool: null }));
  closeInspection(true);
}

$('close-tool').addEventListener('click', returnToTools);
preview.dialog.addEventListener('close', () => {
  if (activeTool && !isPlayground && !preview.dialog.open) returnToTools();
});

$('tool-list').addEventListener('click', (event) => {
  const item = event.target.closest('a[data-tool-id]');
  if (!item || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  history.pushState({ openedCatalogTool: true }, '', item.href);
  inspect(item.dataset.toolId, { focus: true });
});

async function loadTools({ discover = false } = {}) {
  const request = ++catalogRequest;
  const list = $('tool-list');
  list.setAttribute('aria-busy', 'true');
  try {
    if (!catalog.length) {
      const directory = await api('/v1/tools');
      if (request !== catalogRequest) return;
      desks = shelf === 'playbook' && Boolean(directory.desks?.length);
      catalog = forPlaybookShelf(directory.tools, desks ? directory.desks : null);
      categories = desks ? directory.desks : directory.categories;
    }
    const parameters = new URLSearchParams(location.search);
    const category = parameters.get('category');
    activeCategory = categories.some(({ id }) => id === category) ? category : null;
    const term = $('search').value.trim();
    matches = catalog.filter((tool) => matchesCatalogTool(tool, term));
    const exact = catalog.find(({ id }) => id === term.toLowerCase());
    if (exact) matches = [exact];
    else if (discover && term.length > 1) {
      renderCatalog();
      const results = await api('/v1/discover', { query: term }).then((data) => [...data.results, ...(data.playbooks ?? [])], () => []);
      if (request !== catalogRequest) return;
      const byId = new Map(catalog.map(tool => [tool.id, tool]));
      const suggested = results.map(tool => byId.get(tool.id ?? tool.toolId)).filter(Boolean);
      matches = [...new Set(desks ? [...suggested, ...matches] : [...matches, ...suggested])];
    }
    renderCatalog();
  } catch (failure) {
    if (request !== catalogRequest) return;
    $('tool-count').textContent = 'Unavailable';
    list.replaceChildren(element('p', failure.message, 'error'));
  } finally {
    if (request === catalogRequest) list.setAttribute('aria-busy', 'false');
  }
}

$('discover-form').addEventListener('submit', (event) => {
  event.preventDefault();
  history.replaceState(null, '', catalogUrl({ q: $('search').value.trim() }));
  void loadTools({ discover: true });
});
$('search').addEventListener('input', () => {
  history.replaceState(null, '', catalogUrl({ q: $('search').value.trim() }));
  if (catalog.length) void loadTools();
});
$('catalog-search-icon').append(toolCatalogIcon('search'));
$('catalog-title').textContent = shelfCopy.title;
$('catalog-intro').textContent = shelfCopy.intro;
$('search').placeholder = shelfCopy.search;
document.querySelector('label[for="search"]').textContent = `Search ${shelfCopy.noun[1]}`;
if (shelfCopy.other[2]) {
  const [lead, text, href] = shelfCopy.other;
  const note = element('p', lead, 'catalog-shelf-note');
  note.append(Object.assign(element('a', text), { href }));
  $('catalog-intro').after(note);
}
if (shelf === 'playbook') document.title = 'TracePier · Playbooks';

function syncDirectory() {
  const parameters = new URLSearchParams(location.search);
  const toolId = parameters.get('tool');
  $('search').value = (parameters.get('q') ?? '').slice(0, 256);
  void loadTools({ discover: Boolean($('search').value) });
  if (/^[a-z0-9_.]{1,128}$/.test(toolId ?? '')) {
    if (activeTool !== toolId) void inspect(toolId);
  } else closeInspection(Boolean(activeTool));
}

function showView() {
  const linkedTool = new URLSearchParams(location.search).get('tool');
  const hasToolLink = /^[a-z0-9_.]{1,128}$/.test(linkedTool ?? '');
  const browsing = isPrepaid || accountMode || hasToolLink || ['/tools', '/playbooks'].includes(location.pathname) || location.hash === '#catalog';
  $('catalog-view').hidden = !browsing;
  $('research-view').hidden = browsing;
  for (const page of ['/tools', '/playbooks']) {
    const catalogLink = document.querySelector(`.site-nav a[href="${page}"]`);
    if (!catalogLink) continue;
    if (browsing && page === `/${shelf}s`) catalogLink.setAttribute('aria-current', 'page');
    else catalogLink.removeAttribute('aria-current');
  }
  if (browsing && !listLoaded) {
    listLoaded = true;
    syncDirectory();
  }
}

try {
  const health = await api('/health');
  isManaged = health.mode === 'managed';
  isPrepaid = health.billing === 'prepaid';
  accountMode = health.customerAccess?.accounts === true;
  if (accountMode && health.customerAccess?.sessions) {
    const { customer } = await api('/v1/customer/session');
    if (customer) {
      accountSession = { id: customer.id };
      $('gateway-usage').textContent = 'Checking balance…';
      void refreshUsage();
    }
  }
  renderGateway();
  if (isPrepaid) setStatus($('connection'), health.features?.freeRuns ? 'Free beta' : 'Prepaid gateway', 'ready');
  else if (isManaged) setStatus($('connection'), 'Managed gateway', 'ready');
  else if (health.coingeckoConfigured) setStatus($('connection'), 'CoinGecko key configured', 'ready');
  else if (health.providers?.solana) setStatus($('connection'), 'Solana RPC configured', 'ready');
  else setStatus($('connection'), 'Provider key needed', 'setup');
} catch {
  setStatus($('connection'), 'API unavailable', 'setup');
}
window.addEventListener('hashchange', showView);
window.addEventListener('popstate', () => { if (listLoaded) syncDirectory(); });
showView();
