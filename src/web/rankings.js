const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat('en-US');
const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const share = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const periods = [...document.querySelectorAll('[data-period]')];
const listIds = ['runs-list', 'calls-list', 'growth-list', 'leaders-list'];
const visibleRows = 10;
const initialFilters = new URLSearchParams(location.search);
let period = initialFilters.get('days') === '30' ? 30 : 7;
let snapshot;
let request;

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text != null) result.textContent = text;
  if (className) result.className = className;
  return result;
}

// Playbooks have their own page; tools stay on the tools page.
function catalogHref(category, parameters) {
  return category === 'playbooks'
    ? `/playbooks?${new URLSearchParams(Object.fromEntries(Object.entries(parameters).filter(([key]) => key === 'tool')))}`
    : `/tools?${new URLSearchParams({ ...parameters, category, view: 'tools' })}`;
}

function toolLink(tool, label = tool.name) {
  const link = node('a', label);
  link.href = catalogHref(tool.category, { tool: tool.toolId });
  return link;
}

function emptyPanel(copy) {
  return node('p', copy, 'rank-empty');
}

function renderStatus(title, copy, { retry = false } = {}) {
  const panel = $('rank-state');
  const action = retry ? node('button', 'Retry', 'button') : node('a', 'Browse skills', 'button');
  if (retry) {
    action.type = 'button';
    action.addEventListener('click', load);
  } else {
    action.href = '/tools';
  }
  const text = node('div');
  text.append(node('h2', title), node('p', copy));
  panel.className = 'rank-state framed';
  panel.replaceChildren(text, action);
  panel.hidden = false;
}

function delta(current, previous) {
  return previous > 0 ? current / previous - 1 : null;
}

function byCalls(a, b) {
  return b.calls - a.calls || b.runs - a.runs || a.name.localeCompare(b.name);
}

function byGrowth(a, b) {
  return delta(b.calls, b.previousCalls) - delta(a.calls, a.previousCalls) || byCalls(a, b);
}

function renderTable(targetId, tools, measure, emptyCopy) {
  const target = $(targetId);
  if (!tools.length) {
    target.replaceChildren(emptyPanel(emptyCopy));
    return;
  }

  const previous = measure === 'runs' ? 'previousRuns' : 'previousCalls';
  const categories = new Map(snapshot.categories.map(({ id, name }) => [id, name]));
  const table = node('table');
  const head = table.createTHead().insertRow();
  for (const heading of ['Rank', 'Tool', measure === 'runs' ? 'Runs' : 'Calls', 'Change', 'Details']) {
    const cell = node('th');
    cell.scope = 'col';
    cell.append(node('span', heading, heading === 'Details' ? 'visually-hidden' : ''));
    head.append(cell);
  }
  const body = table.createTBody();
  tools.forEach((tool, index) => {
    const row = body.insertRow();
    row.hidden = index >= visibleRows;
    row.insertCell().textContent = number.format(index + 1);
    const name = node('th');
    name.scope = 'row';
    name.append(node('strong', tool.name));
    const category = categories.get(tool.category) ?? 'TracePier tool';
    name.append(node('small', measure === 'runs' ? category : tool.toolId));
    row.append(name);
    row.insertCell().textContent = number.format(tool[measure]);
    const change = row.insertCell();
    const growth = delta(tool[measure], tool[previous]);
    change.textContent = growth === null ? 'New' : percent.format(growth);
    if (growth === null) change.title = 'No successful activity in the previous period';
    if (growth > 0) change.className = 'rising';
    if (growth < 0) change.className = 'falling';
    const actionCell = row.insertCell();
    const link = toolLink(tool, 'Open');
    link.className = 'row-link';
    link.setAttribute('aria-label', `Open ${tool.name}`);
    actionCell.append(link);
  });
  target.replaceChildren(table);
  if (tools.length <= visibleRows) return;

  const footer = node('div', null, 'rank-table-footer');
  const more = node('button', `Show all ${tools.length}`, 'button');
  more.type = 'button';
  more.setAttribute('aria-expanded', 'false');
  more.addEventListener('click', () => {
    const expanded = more.getAttribute('aria-expanded') === 'true';
    for (const row of Array.from(body.rows).slice(visibleRows)) row.hidden = expanded;
    more.setAttribute('aria-expanded', String(!expanded));
    more.textContent = expanded ? `Show all ${tools.length}` : `Show top ${visibleRows}`;
  });
  footer.append(more);
  target.append(footer);
}

function renderCalls() {
  if (!snapshot) return;
  const category = $('calls-category').value;
  const matches = snapshot.tools.filter((tool) => !category || tool.category === category).sort(byCalls);
  renderTable('calls-list', matches, 'calls', 'No successful provider calls for this selection.');
}

function renderCategories() {
  const live = snapshot.status === 'ready';
  $('categories-description').textContent = live ? 'Share of successful provider calls in the selected period.' : 'Tool counts show what is available in the catalog.';
  const total = live ? snapshot.totals.calls : snapshot.totals.catalog;
  const categories = [...snapshot.categories].sort((a, b) => live ? b.calls - a.calls : b.listed - a.listed);
  const list = node('ul', null, 'category-map');
  for (const category of categories) {
    const value = live ? category.calls : category.listed;
    const row = node('li', null, 'category-tile framed');
    const link = node('a', category.name);
    link.href = catalogHref(category.id, {});
    const count = node('p', number.format(value), 'category-count');
    count.append(node('span', live ? 'calls' : 'tools'));
    const bar = node('meter');
    bar.min = 0;
    bar.max = total || 1;
    bar.value = value;
    bar.setAttribute('aria-label', `${category.name}, ${total ? share.format(value / total) : '0%'} of ${live ? 'calls' : 'catalog tools'}`);
    row.append(link, count, bar);
    list.append(row);
  }
  $('rank-categories').replaceChildren(list);
}

function renderLeaders() {
  const host = $('leaders-list');
  if (!snapshot.tools.length) {
    host.replaceChildren(emptyPanel('Category leaders appear after the gateway records successful calls.'));
    return;
  }
  const grid = node('div', null, 'category-leaders');
  for (const category of snapshot.categories.filter(({ calls }) => calls > 0).sort((a, b) => b.calls - a.calls)) {
    const card = node('article', null, 'category-leader framed');
    const link = node('a', category.name);
    link.href = catalogHref(category.id, {});
    const heading = node('h3');
    heading.append(link);
    const entries = node('ol');
    for (const tool of snapshot.tools.filter(({ category: id }) => id === category.id).sort(byCalls).slice(0, 3)) {
      const entry = node('li');
      const details = node('div');
      details.append(toolLink(tool), node('span', number.format(tool.calls)));
      entry.append(details);
      entries.append(entry);
    }
    card.append(heading, entries);
    grid.append(card);
  }
  host.replaceChildren(grid);
}

function render(result) {
  snapshot = result;
  const local = snapshot.status === 'unavailable';
  const { from, to } = snapshot.window;
  $('rank-window').textContent = local ? 'Local catalog' : `${date.format(new Date(from))} – ${date.format(new Date(to))} · UTC`;
  $('rank-runs').textContent = local ? '—' : number.format(snapshot.totals.runs);
  $('rank-calls').textContent = local ? '—' : number.format(snapshot.totals.calls);
  $('rank-tools').textContent = number.format(snapshot.totals.catalog);
  const selected = new URLSearchParams(location.search).get('category');
  const options = [new Option('All categories', ''), ...snapshot.categories.map(({ id, name }) => new Option(name, id))];
  $('calls-category').replaceChildren(...options);
  $('calls-category').value = snapshot.categories.some(({ id }) => id === selected) ? selected : '';
  $('rank-filter').hidden = !snapshot.tools.length;
  const ranked = [...snapshot.tools].sort((a, b) => b.runs - a.runs || byCalls(a, b));
  const growing = snapshot.tools.filter(({ calls, previousCalls }) => previousCalls > 0 && calls > previousCalls).sort(byGrowth);
  renderTable('runs-list', ranked, 'runs', 'No tool runs to rank in this period.');
  renderCalls();
  renderCategories();
  renderLeaders();
  renderTable('growth-list', growing, 'calls', 'No tools grew from a measured baseline in this period.');
  if (local) renderStatus('Rankings need a managed gateway', 'This local instance can show catalog coverage. Usage appears after a managed gateway records successful requests.');
  else $('rank-state').hidden = true;
}

async function load() {
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  $('rank-content').setAttribute('aria-busy', 'true');
  $('rank-window').textContent = 'Loading usage';
  try {
    const response = await fetch(`/v1/rankings?days=${period}`, { signal });
    if (!response.ok) throw new Error('Rankings are temporarily unavailable.');
    const result = await response.json();
    if (!signal.aborted) render(result);
  } catch {
    if (signal.aborted) return;
    snapshot = undefined;
    $('rank-window').textContent = 'Usage unavailable';
    for (const id of ['rank-runs', 'rank-calls', 'rank-tools']) $(id).textContent = '—';
    for (const id of [...listIds, 'rank-categories']) $(id).replaceChildren(emptyPanel('Data unavailable.'));
    $('rank-content').hidden = true;
    renderStatus('Rankings unavailable', 'The gateway could not load usage.', { retry: true });
  } finally {
    if (!signal.aborted) {
      $('rank-content').setAttribute('aria-busy', 'false');
      if (snapshot) $('rank-content').hidden = false;
    }
  }
}

function updateFilter(name, value) {
  const url = new URL(location.href);
  if (value) url.searchParams.set(name, value);
  else url.searchParams.delete(name);
  history.replaceState(null, '', url);
}

for (const button of periods) {
  button.setAttribute('aria-pressed', String(Number(button.dataset.period) === period));
  button.addEventListener('click', () => {
    const next = Number(button.dataset.period);
    if (next === period && snapshot) return;
    period = next;
    updateFilter('days', next === 7 ? null : next);
    for (const candidate of periods) candidate.setAttribute('aria-pressed', String(candidate === button));
    load();
  });
}

$('calls-category').addEventListener('change', (event) => {
  updateFilter('category', event.target.value);
  renderCalls();
});
load();
