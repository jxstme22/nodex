const iconPaths = {
  trenching: 'M3 18h18 M4 14l4-6 4 5 5-9 3 6',
  meteora: 'M4 5v14 M9 9v10 M14 4v15 M19 11v8 M2 19h20',
  decisions: 'M4 5h6v5H4z M14 14h6v5h-6z M10 7h7v4 M7 10v6h4',
  guard: 'M12 3l8 3v5c0 5-3 8-8 10-5-2-8-5-8-10V6z M8 11l3 3 5-5',
  playbooks: 'M9 6h11 M9 12h11 M9 18h11 M3.5 6l1.5 1.5L7.5 5 M3.5 12l1.5 1.5L7.5 11 M3.5 18l1.5 1.5L7.5 17',
  all: 'M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z',
  search: 'M16 16l4 4 M17.5 11a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0Z',
  market: 'M4 5v14h16 M7.5 15l3.5-4 3 2 5-6',
  pools: 'M3.5 9c2-2 4-2 6 0s4 2 6 0 4-2 5 0 M3.5 15c2-2 4-2 6 0s4 2 6 0 4-2 5 0',
  tokens: 'M12 3.5 20 8v8l-8 4.5L4 16V8l8-4.5Z M4 8l8 4.5L20 8 M12 12.5v8',
  wallets: 'M19 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2 M4 8h14a2 2 0 0 1 2 2v5h-5a2.5 2.5 0 0 1 0-5h5 M15 12.5h.01',
  assets: 'M4 9h16L12 4 4 9Z M4 20h16 M7 9v7 M12 9v7 M17 9v7',
  coingecko: 'M4 5v14h16 M8 10v5 M12 7v9 M16 10v6 M8 11.5h.01 M12 13h.01 M16 12.5h.01',
  solana: 'M6 7h13l-2-2H4l2 2Z M6 11h13l-2 2H4l2-2Z M6 19h13l-2-2H4l2 2Z',
  cryptonode: 'M7.5 12h4.5 M12 12l3.75-4.5 M12 12l3.75 4.5 M7.5 12a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0ZM21 6.5a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0ZM21 17.5a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0Z',
};
const svgNamespace = 'http://www.w3.org/2000/svg';
export const providerLabels = { coingecko: 'CoinGecko', solana: 'Solana', jupiter: 'Jupiter', raydium: 'Raydium', tracepier: 'TracePier', cryptonode: 'TracePier' };
const providerImages = { coingecko: 'coingecko.png', solana: 'solana.svg', jupiter: 'jupiter.svg', raydium: 'raydium.svg', tracepier: 'tracepier.svg', cryptonode: 'tracepier.svg' };
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const count = new Intl.NumberFormat('en-US');

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function toolCatalogIcon(id) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('class', 'tool-catalog-icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', iconPaths[id] ?? iconPaths.all);
  svg.append(path);
  return svg;
}

export function providerMarks(providers, { label = false } = {}) {
  const strip = element('span', 'catalog-provider-marks');
  for (const provider of new Set(providers)) {
    if (!Object.hasOwn(providerImages, provider)) continue;
    const img = element('img');
    img.src = `/brand/${providerImages[provider]}`;
    img.width = img.height = 22;
    img.alt = label ? '' : providerLabels[provider];
    strip.append(img);
  }
  if (label) strip.append(element('span', '', providers.map((id) => providerLabels[id] ?? id).join(' + ')));
  return strip;
}

export function toolMarks(tool) {
  const sources = tool.sourceProviders ?? [tool.provider];
  return providerMarks(sources.length > 1 ? sources : [tool.provider]);
}

// One line that says what kind of entry this is, plus links between the two shelves.
export function toolNotes(tool, catalog = []) {
  const sources = (tool.sourceProviders ?? [tool.provider]).filter(Boolean).map((id) => providerLabels[id] ?? id);
  const notes = [];
  const kind = tool.class === 'playbook' ? `Playbook · cross-checks ${sources.join(' + ')}`
    : tool.class === 'computed' ? `Skill · computed by TracePier from ${sources.join(' + ')}`
      : `Tool · one source: ${sources.join(' + ')}`;
  notes.push(element('p', 'catalog-note catalog-note-kind', kind));
  if (tool.requiresWorkspaceKey?.includes('coingecko')) {
    notes.push(element('p', 'catalog-note', 'Live runs use your own CoinGecko key. Add it under Controls in the dashboard.'));
  }
  const nameOf = (id) => catalog.find((entry) => (entry.id ?? entry.toolId) === id)?.name ?? id;
  if (tool.supersededBy) {
    const note = element('p', 'catalog-note', `Replaced by ${nameOf(tool.supersededBy)}. It still runs under the same ID. `);
    const anchor = element('a', '', 'Open the Playbook');
    anchor.href = `/playbooks?${new URLSearchParams({ tool: tool.supersededBy })}`;
    note.append(anchor);
    notes.push(note);
  } else if (tool.answeredBy) {
    const note = element('p', 'catalog-note', 'Want a graded answer instead of data? ');
    const anchor = element('a', '', `Use ${nameOf(tool.answeredBy)}`);
    anchor.href = `/playbooks?${new URLSearchParams({ tool: tool.answeredBy })}`;
    note.append(anchor);
    notes.push(note);
  }
  return notes;
}

export function bindToolPreview() {
  const dialog = document.createElement('dialog');
  dialog.className = 'catalog-preview framed';
  dialog.setAttribute('aria-labelledby', 'tool-preview-title');
  const head = element('header', 'catalog-preview-head');
  const title = element('h2', '', 'Tool details');
  title.id = 'tool-preview-title';
  const close = element('form');
  close.method = 'dialog';
  close.append(element('button', 'button', 'Close'));
  head.append(title, close);
  const body = element('div', 'catalog-preview-body');
  dialog.append(head, body);
  document.body.append(dialog);
  return {
    dialog,
    show(tool, action, notes = []) {
      title.textContent = tool.name;
      body.replaceChildren(element('p', '', tool.description), ...notes);
      if (tool.provider) body.prepend(toolMarks(tool));
      if (action) body.append(action);
      if (!dialog.open) dialog.showModal();
    },
    close() { if (dialog.open) dialog.close(); },
  };
}

// Use the server's desk order on both the public shelf and the signed-in catalog.
// Retain the full catalog entries when search results carry only discovery metadata.
export function forPlaybookShelf(tools, desks) {
  if (!desks?.length) return tools;
  const order = new Map(desks.map(({id}, i) => [id, i]));
  return tools.map(tool => ({ ...tool, category: tool.desk }))
    .sort((a, b) => (order.get(a.desk) ?? desks.length) - (order.get(b.desk) ?? desks.length));
}

export function matchesCatalogTool(tool, search) {
  const words = [tool.id ?? tool.toolId, tool.name, tool.description, tool.desk ?? '', ...(tool.tags ?? []), tool.provider, ...(tool.sourceProviders ?? [])]
    .join(' ').toLowerCase();
  return search.trim().toLowerCase().split(/\s+/).every((term) => words.includes(term));
}

export function renderToolFilters(container, categories, tools, selectedCategory, onSelect, allLabel = 'All skills') {
  const availableCategories = [{ id: '', name: allLabel }, ...categories];
  let rail = container.querySelector('.tool-catalog-filter-list');
  let select = container.querySelector('.tool-catalog-select');
  if (!rail || rail.childElementCount !== availableCategories.length || availableCategories.some(({ id }, index) => rail.children[index]?.dataset.category !== id)) {
    rail = element('div', 'tool-catalog-filter-list');
    select = element('select', 'tool-catalog-select');
    select.setAttribute('aria-label', 'Filter tools by category');
    for (const { id, name } of availableCategories) {
      const button = element('button', 'tool-catalog-filter');
      button.type = 'button';
      button.dataset.category = id;
      button.append(toolCatalogIcon(id || 'all'), element('span', 'tool-catalog-filter-name', name), element('span', 'tool-catalog-filter-count'));
      const option = element('option');
      option.value = id;
      rail.append(button);
      select.append(option);
    }
    container.replaceChildren(rail, select);
  }
  rail.onclick = (event) => {
    const control = event.target.closest('button[data-category]');
    if (control && rail.contains(control)) onSelect(control.dataset.category);
  };
  select.onchange = () => onSelect(select.value);
  const totals = new Map([['', tools.length]]);
  for (const tool of tools) totals.set(tool.category, (totals.get(tool.category) ?? 0) + 1);
  for (const [index, { id, name }] of availableCategories.entries()) {
    const total = count.format(totals.get(id) ?? 0);
    rail.children[index].setAttribute('aria-pressed', String(id === (selectedCategory ?? '')));
    rail.children[index].lastElementChild.textContent = total;
    select.options[index].textContent = `${name} (${total})`;
  }
  select.value = selectedCategory ?? '';
}

function priceLabel(tool) {
  if (tool.access === 'unavailable') return ['Unavailable', 'unavailable'];
  const price = tool.pricing?.maxCostMicros;
  if (Number.isSafeInteger(price)) return price > 0 ? [`${money.format(price / 1_000_000)} per run`, 'priced'] : ['Free', 'free'];
  if (tool.access === 'partial') return ['Partial coverage', 'partial'];
  const calls = tool.maxProviderCalls;
  return Number.isSafeInteger(calls)
    ? [`${calls} provider ${calls === 1 ? 'call' : 'calls'} max`, 'neutral']
    : ['Available', 'free'];
}

export function renderToolCards(container, tools, { href, onSelect, selectedId } = {}) {
  container.replaceChildren(...tools.map((tool) => {
    const id = tool.id ?? tool.toolId;
    const control = element(href ? 'a' : 'button', 'tool-catalog-card framed');
    const sources = (tool.sourceProviders ?? [tool.provider]).filter(Boolean);
    control.dataset.toolId = id;
    if (href) control.href = href(tool);
    else {
      control.type = 'button';
      control.dataset.id = id;
      control.setAttribute('aria-pressed', String(selectedId === id));
      control.addEventListener('click', () => onSelect?.(id));
    }
    const heading = element('span', 'tool-catalog-card-heading');
    const mark = element('span', 'tool-catalog-card-icon');
    if (sources.length > 1) mark.dataset.tone = 'combined';
    else if (tool.provider === 'coingecko') mark.dataset.tone = 'market';
    mark.replaceChildren(toolMarks(tool));
    heading.append(mark, element('strong', 'tool-catalog-card-name', tool.name));
    const meta = element('span', 'tool-catalog-card-meta');
    const provider = element('span', 'tool-catalog-provider');
    provider.append(element('i', 'tool-catalog-provider-dot'), element('span', '', sources.map((id) => providerLabels[id] ?? id).join(' + ')));
    if (sources.length > 1) provider.dataset.tone = 'combined';
    const [label, tone] = priceLabel(tool);
    const price = element('span', 'tool-catalog-price', label);
    price.dataset.tone = tone;
    meta.append(provider, price);
    control.append(heading, element('span', 'tool-catalog-card-description', tool.description), meta);
    return control;
  }));
}
