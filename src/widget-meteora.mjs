// Every amount in a comparison comes from one settled result. Edits only
// supply a future run, and changing the selected pool never issues a request.
const FIND = 'pb.solana.fee_pools';
const COMPARE = 'pb.solana.compare_ranges';
const TRADE = 'pb.solana.trade_or_lp';
const RESET = 'pb.solana.reset_or_wait';
const SESSION = 'pb.solana.lp_session';
const FEES = 'pb.solana.fees_vs_hold';
const DELAY = 'pb.solana.keep_up';
const list = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
const label = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0, 70) : '';
const fields = {
  capitalSol: ['Budget (SOL)', 0.001, 10000, 1],
  widthPct: ['Half-width (%)', 0.01, 50, 2],
  movePct: ['Price move (%)', 0.1, 95, 10],
  costBps: ['Cost (bps)', 0, 3000, 100],
  delaySeconds: ['Delay (sec)', 1, 3600, 60],
};

function numberField(node, key, initial) {
  const [title, min, max, fallback] = fields[key];
  const field = node('label', 'nx-lp-field');
  const input = node('input');
  Object.assign(input, { type: 'number', name: key, required: true, min, max, inputMode: key === 'delaySeconds' ? 'numeric' : 'decimal',
    step: key === 'delaySeconds' ? '1' : 'any', value: Number.isFinite(initial) ? initial : fallback });
  field.append(node('span', null, title), input);
  return { field, input };
}

function selector(node, title, options) {
  const select = node('select');
  select.setAttribute('aria-label', title);
  for (const [value, text] of options) {
    const option = node('option', null, text);
    option.value = value;
    select.append(option);
  }
  return select;
}

function poolName(ctx, pool) {
  return label(pool.name) || ctx.shortAddress(pool.poolAddress);
}

function poolExplorer(ctx, root, heading, pools) {
  const { node, shortAddress, usd, units, data } = ctx;
  const table = node('div', 'nx-lp-list');
  const head = node('div', 'nx-lp-row nx-lp-muted');
  head.append(node('span', null, 'Pool'), node('span', null, 'Two-way'), node('span', null, 'Est. fees'));
  table.append(head);
  const facts = node('div', 'nx-lp-facts');
  let selected = pools[0];
  const rows = pools.map(pool => {
    const button = node('button', 'nx-lp-row');
    button.type = 'button';
    const identity = node('span');
    identity.append(node('strong', null, poolName(ctx, pool)), node('small', null, shortAddress(pool.poolAddress)));
    button.title = pool.poolAddress;
    button.append(identity, node('span', null, Number.isInteger(pool.twoWayWindows) ? pool.twoWayWindows + ' / 3' : '—'),
      node('span', null, usd(pool.baseFeeEstimateUsd) ?? '—'));
    button.addEventListener('click', () => choose(pool));
    table.append(button);
    return button;
  });
  function choose(pool) {
    selected = pool;
    rows.forEach((button, index) => button.setAttribute('aria-pressed', String(pools[index] === pool)));
    const quote = pool.exit?.status === 'quoted' ? units(pool.exit.solOut, ' SOL')
      : pool.exit?.status === 'no_route' ? 'No route' : 'Unavailable';
    const stats = [
      ['Volume', usd(pool.volumeUsd)], ['Swaps', units(pool.swaps)],
      ['Active bin', units(pool.activeLiquiditySol, ' SOL')], ['Bin step', units(pool.binStep, ' bps')],
      ['Largest swap', ctx.percent(pool.largestTradePct)], ['Sale quote', quote],
    ];
    facts.replaceChildren(...stats.map(([name, value]) => {
      const cell = node('div');
      cell.append(node('span', 'nx-lp-muted', name), node('strong', null, value ?? '—'));
      return cell;
    }));
  }
  if (pools.length > 1) {
    const options = [['all', 'All pools']];
    if (pools.some(p => p.twoWayWindows > 0)) options.push(['both', 'Two-way swaps']);
    if (pools.some(p => p.exit?.status === 'quoted')) options.push(['quote', 'Sale quoted']);
    if (options.length > 1) {
      const filter = selector(node, 'Filter verified pools', options);
      filter.addEventListener('change', () => {
        rows.forEach((row, i) => {
          row.hidden = filter.value === 'both' ? !(pools[i].twoWayWindows > 0)
            : filter.value === 'quote' && pools[i].exit?.status !== 'quoted';
        });
        if (rows[pools.indexOf(selected)].hidden) choose(pools[rows.findIndex(row => !row.hidden)]);
      });
      heading.append(filter);
    }
  }
  choose(selected);
  const exclusions = list(data.summary.exclusions);
  const probe = units(data.subject.capitalSol, ' SOL');
  const note = 'Two-way windows have buys and sells in the same five minutes. Fees cover the whole pool.' +
    (probe ? ' Sale quotes use the original ' + probe + ' budget.' : '');
  root.append(table, facts, node('p', 'nx-lp-muted', note));
  if (exclusions.length) root.append(node('p', 'tone-warn', exclusions.length + ' excluded · ' +
    exclusions.map(e => label(e.reason) || 'Unverified pool').join(' · ')));
  return () => selected;
}

function outcomes(ctx, root, pool) {
  const { node, data: { summary: s }, toolId, units, percent, shortAddress } = ctx;
  const ranges = toolId === COMPARE;
  const rows = list(ranges ? s.ranges : s.options);
  if (!rows.length || !Number.isFinite(s.movePct) || !(s.capitalSol > 0)) return;
  const title = node('div', 'nx-lp-heading');
  const basis = selector(node, 'Compare in SOL', [['value', 'End value'], ['change', 'Gain / loss']]);
  title.append(node('strong', null, 'Results in SOL'), basis);
  const table = node('table', 'nx-lp-outcomes');
  table.setAttribute('aria-label', 'Recorded scenarios in SOL');
  const head = node('thead'), tr = node('tr'), body = node('tbody');
  for (const text of [ranges ? 'Shape' : 'Choice', '−' + percent(s.movePct), 'Flat', '+' + percent(s.movePct)]) {
    tr.append(node('th', null, text));
  }
  head.append(tr);
  table.append(head, body);
  function refresh() {
    const change = basis.value === 'change';
    body.replaceChildren(...rows.map(row => {
      const line = node('tr');
      line.append(node('th', null, label(ranges ? row.shape : row.action) || '—'));
      for (const key of ['downSol', 'flatSol', 'upSol']) {
        if (!Number.isFinite(row[key])) {
          line.append(node('td', null, '—'));
          continue;
        }
        const value = change ? Number((row[key] - s.capitalSol).toFixed(10)) : row[key];
        const tone = !change || !value ? '' : value > 0 ? 'tone-ok' : 'tone-bad';
        const rounded = Math.abs(value) >= 0.001 ? Number(value.toPrecision(4)) : value;
        const cell = node('td', tone, (change && value > 0 ? '+' : '') + units(rounded));
        cell.title = String(value) + ' SOL';
        cell.setAttribute('aria-label', cell.title);
        line.append(cell);
      }
      return line;
    }));
  }
  basis.addEventListener('change', refresh);
  refresh();
  const caption = [poolName(ctx, pool), shortAddress(pool.poolAddress), units(s.capitalSol, ' SOL'),
    Number.isFinite(s.requestedHalfWidthPct) && percent(s.requestedHalfWidthPct) + ' half-width', units(s.costBps, ' bps per swap')];
  root.append(title, node('p', 'nx-lp-muted', caption.filter(Boolean).join(' · ')), table);
  if (s.widthCapped) root.append(node('p', 'tone-warn',
    'Width capped at ' + s.effectiveHalfWidthBins + ' bins per side. Check the modeled boundaries.'));
  if (toolId === RESET) {
    const source = s.inventoryBasis === 'position_shares' ? 'Position shares' : 'Hypothetical inventory';
    root.append(node('p', 'nx-lp-muted', source + ' · bins ' + s.lowerBin + ' to ' + s.upperBin +
      (s.inRange ? ' · in range' : ' · ' + percent(s.reentryMovePct) + ' to re-enter') +
      ' · ' + (units(s.options?.[1]?.swapSol, ' SOL') ?? 'unknown amount') + ' to swap if recentered'));
  }
}

function scenarios(ctx, root, selected) {
  const { node, data: { subject }, action, toolId, address } = ctx;
  const reset = toolId === RESET;
  const fromPosition = reset && subject.positionAddress != null;
  const grid = node('div', 'nx-lp-inputs');
  const note = node('p', 'nx-lp-muted');
  const buttons = node('div', 'nx-lp-actions');
  const inputs = [];
  const keys = ['capitalSol', 'widthPct', 'movePct', 'costBps'];
  if (fromPosition) keys.shift();
  for (const key of keys) {
    const { input, field } = numberField(node, key, subject[key]);
    inputs.push(input);
    grid.append(field);
    input.addEventListener('input', () => {
      note.textContent = 'Run a comparison to apply edits. The displayed results use the original inputs.';
    });
  }
  function args() {
    if (inputs.some(input => !input.reportValidity())) return null;
    return { poolAddress: selected().poolAddress, ...Object.fromEntries(inputs.map(input => [input.name, input.valueAsNumber])) };
  }
  if (reset) {
    const position = address(subject.positionAddress);
    const { lowerBin, upperBin } = subject;
    if (fromPosition ? !position || position === selected().poolAddress :
      !Number.isInteger(lowerBin) || !Number.isInteger(upperBin) || lowerBin > upperBin ||
      upperBin - lowerBin >= 70 || lowerBin < -443636 || upperBin > 443636) return;
    buttons.append(action('Recheck options', RESET, () => {
      const values = args();
      return values && { ...values, ...(fromPosition ? { positionAddress: position } : { lowerBin, upperBin }) };
    }, { primary: true }));
  } else {
    buttons.append(action('Compare ranges', COMPARE, args, { primary: toolId !== TRADE }),
      action('Trade, LP or pass?', TRADE, args, { primary: toolId === TRADE }));
    if (toolId === FIND) buttons.append(action('Refresh pools', FIND, () => {
      const budget = inputs[0];
      if (!budget.reportValidity()) return null;
      const scan = { capitalSol: budget.valueAsNumber };
      if (Number.isInteger(subject.limit) && subject.limit >= 1 && subject.limit <= 5) scan.limit = subject.limit;
      if (subject.tokenAddress != null) {
        if (!address(subject.tokenAddress)) return null;
        scan.tokenAddress = subject.tokenAddress;
      }
      return scan;
    }));
  }
  note.textContent = 'Half-width starts at the center. 100 bps means 1% per swap.';
  root.append(grid, note, buttons);
}

function walletLookup(ctx, root, selected) {
  const { node, action, address } = ctx;
  const toggle = node('button', 'nx-lp-toggle', 'Check a wallet in this pool');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  const group = node('div', 'nx-lp-lookup');
  const field = node('label', 'nx-lp-field');
  const wallet = node('input');
  Object.assign(wallet, { name: 'wallet', type: 'text', autocomplete: 'off', spellcheck: false, required: true,
    placeholder: 'Solana public address' });
  field.append(node('span', null, 'Public wallet for the selected pool'), wallet);
  const replay = action('Replay LP session', SESSION, () => {
    const key = address(wallet.value.trim());
    wallet.setCustomValidity(key ? '' : 'Enter a valid public Solana wallet address.');
    if (!wallet.reportValidity() || !key) return null;
    return { wallet: key, pool: selected().poolAddress };
  });
  group.append(field, replay);
  group.hidden = true;
  wallet.addEventListener('input', () => wallet.setCustomValidity(''));
  wallet.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) {
      event.preventDefault();
      replay.click();
    }
  });
  toggle.addEventListener('click', () => {
    group.hidden = !group.hidden;
    toggle.setAttribute('aria-expanded', String(!group.hidden));
    if (!group.hidden) wallet.focus();
  });
  root.append(toggle, group);
}

function history(ctx, root) {
  const { node, action, data, toolId, address, shortAddress } = ctx;
  const subject = data.subject;
  const delay = toolId === DELAY;
  const owner = address(delay ? subject.walletAddress : subject.wallet);
  const pool = delay ? subject.poolAddress : subject.pool;
  const position = delay ? subject.positionAddress : subject.position;
  if (!owner || (pool && !address(pool)) || (position && !address(position))) return null;
  const base = { wallet: owner, ...(pool && {pool}), ...(position && {position}) };
  if (Number.isInteger(subject.limit) && subject.limit >= 1 && subject.limit <= 12) base.limit = subject.limit;
  const entries = list(delay ? data.summary.entries : data.summary.positions).filter(row =>
    row.owner === owner && address(row.position) && address(row.pool) &&
    (!pool || pool === row.pool) && (!position || position === row.position));
  const toolbar = node('div', 'nx-lp-history');
  const choose = selector(node, 'Position for the next check', [
    ['', position ? shortAddress(position) : 'All positions'],
    ...entries.map((entry, i) => [String(i), shortAddress(entry.position) + (entry.closedAt ? ' · closed' : '')]),
  ]);
  const { input, field } = numberField(node, 'delaySeconds', subject.delaySeconds);
  const chosen = () => choose.value === '' ? null : entries[Number(choose.value)];
  const scope = () => {
    const entry = chosen();
    return entry ? { ...base, pool: entry.pool, position: entry.position } : { ...base };
  };
  const buttons = node('div', 'nx-lp-actions');
  const reset = node('div', 'nx-lp-actions');
  function updatePosition() {
    const entry = chosen() ?? (entries.length === 1 ? entries[0] : null);
    reset.replaceChildren();
    if (entry && !entry.closedAt && entry.pool !== entry.position) {
      reset.append(action('Reset or wait?', RESET, { poolAddress: entry.pool, positionAddress: entry.position }));
    }
  }
  if (entries.length > 0 && !position) {
    const label = node('label', 'nx-lp-field');
    label.append(node('span', null, 'Position to check'), choose);
    toolbar.append(label);
    choose.addEventListener('change', updatePosition);
  }
  toolbar.append(field);
  if (toolId !== FEES) buttons.append(action('Compare with holding', FEES, scope, { primary: !delay }));
  if (toolId !== SESSION) buttons.append(action('Replay LP session', SESSION, scope));
  buttons.append(action('Test delay', DELAY, () => {
    if (!input.reportValidity()) return null;
    const args = scope();
    return { mode: 'lp', walletAddress: owner, delaySeconds: input.valueAsNumber,
      ...(args.pool && { poolAddress: args.pool }), ...(args.position && { positionAddress: args.position }),
      ...(args.limit && { limit: Math.min(args.limit, 8) }),
      ...(delay && subject.observedAt && { observedAt: subject.observedAt }) };
  }, { primary: toolId !== SESSION }), reset);
  updatePosition();
  root.append(toolbar, buttons);
  if (base.limit > 8) root.append(node('p', 'nx-lp-muted', 'Delay checks inspect up to eight transactions.'));
  return root;
}

export function renderMeteora(ctx) {
  const { data, toolId, node, address } = ctx;
  if (!data?.subject || !data.summary || ![FIND, COMPARE, TRADE, RESET, SESSION, FEES, DELAY].includes(toolId)) return null;
  if (toolId === DELAY && data.subject.mode !== 'lp') return null;
  const root = node('section', 'nx-lp');
  const heading = node('div', 'nx-lp-heading');
  heading.append(node('h2', null, 'Meteora LP Workbench'));
  root.append(heading);
  if (data.status === 'no_data' && toolId === FIND && address(data.subject.tokenAddress)) {
    const { capitalSol, limit } = data.subject;
    if (!(Number.isFinite(capitalSol) && capitalSol >= 0.001 && capitalSol <= 10000 &&
      Number.isInteger(limit) && limit >= 1 && limit <= 5)) return null;
    root.append(node('p', 'nx-lp-muted', 'No verified SOL pair in this sample for ' + ctx.shortAddress(data.subject.tokenAddress) + '. ' +
      'Remove the token filter and check up to ' + limit + (limit === 1 ? ' pool.' : ' pools.')),
      ctx.action('Scan all pools', FIND, { capitalSol, limit }));
    return root;
  }
  if (!['complete', 'partial'].includes(data.status)) return null;
  if (toolId === FEES || toolId === SESSION || toolId === DELAY) return history(ctx, root);
  const pools = list(data.summary.pools).filter(pool => address(pool.poolAddress) &&
    (toolId === FIND || pool.poolAddress === data.subject.poolAddress));
  if (!pools.length) return null;
  const selected = toolId === FIND ? poolExplorer(ctx, root, heading, pools) : () => pools[0];
  if (toolId !== FIND) outcomes(ctx, root, selected());
  scenarios(ctx, root, selected);
  if (toolId !== RESET) walletLookup(ctx, root, selected);
  return root;
}

export const meteoraStyles = `
.nx-lp { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; font-size:13px; min-width:0; font-variant-numeric:tabular-nums; }
.nx-lp :is(h2,p) { margin:0; overflow-wrap:anywhere; }
.nx-lp h2 { font-size:14px; font-weight:600; }
.nx-lp strong { font-weight:550; }
.nx-lp-muted, .nx-lp-field, .nx-lp small { color:var(--soft); font-size:12px; }
.nx-lp-heading, .nx-lp-actions, .nx-lp-history { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.nx-lp-heading { justify-content:space-between; }
.nx-lp-actions:empty { display:none; }
.nx-lp-list { border-block:1px solid var(--line); }
.nx-lp-row { display:grid; grid-template-columns:minmax(0,1fr) minmax(65px,.48fr) minmax(65px,.5fr); align-items:center; gap:6px; width:100%; text-align:right; padding:6px 8px; }
.nx-lp-row span, .nx-lp-facts div { overflow-wrap:anywhere; min-width:0; }
.nx-lp-row span:first-child { text-align:left; }
.nx-lp-row small { display:block; }
.nx-lp button.nx-lp-row { background:none; border:0; color:var(--ink); font:inherit; cursor:pointer; border-radius:7px; margin-block:3px; }
.nx-lp button.nx-lp-row:hover, .nx-lp button.nx-lp-row[aria-pressed=true] { background:var(--panel-inset); }
.nx-lp button.nx-lp-row[aria-pressed=true] { box-shadow:inset 2px 0 0 var(--ink); }
.nx-lp-facts { display:grid; gap:6px; grid-template-columns:repeat(3,minmax(0,1fr)); }
.nx-lp-facts strong { display:block; }
.nx-lp-inputs { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px; padding-top:4px; }
.nx-lp-field { display:grid; gap:4px; min-width:0; }
.nx-lp-field span { overflow-wrap:anywhere; }
.nx-lp :is(input,select) { min-width:0; max-width:100%; font:inherit; font-size:13px; color:var(--ink); background:var(--panel); border:1px solid var(--line); border-radius:7px; padding:6px 8px; min-height:34px; }
.nx-lp input { width:100%; }
.nx-lp-history .nx-lp-field { flex:1 1 116px; }
.nx-lp-history input { max-width:128px; }
.nx-lp-toggle { justify-self:start; border:0; background:none; font:inherit; font-weight:500; cursor:pointer; color:var(--ink); text-decoration:underline; text-underline-offset:.2em; padding:4px 0; text-align:left; }
.nx-lp-lookup { display:flex; gap:8px; flex-wrap:wrap; align-items:end; }
.nx-lp-lookup label { flex:1 1 180px; }
.nx-lp :is(input,select,button):focus-visible { outline:2px solid var(--ink); outline-offset:2px; }
.nx-lp-outcomes { width:100%; table-layout:fixed; font-size:13px; border-collapse:collapse; }
.nx-lp-outcomes :is(td,th) { text-align:right; font-weight:400; padding:7px 1px; overflow-wrap:anywhere; border-bottom:1px solid var(--line); }
.nx-lp-outcomes th:first-child { width:28%; text-align:left; }
.nx-lp-outcomes thead th { color:var(--soft); font-size:12px; }
@media (max-width:510px) {
  .nx-lp-inputs { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .nx-lp-facts { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .nx-lp-outcomes { font-size:12px; }
  .nx-lp :is(input,select) { font-size:16px; }
}
`;
