// A view over the signed result. Filtering and selecting a pool are local operations.
// The host owns credentials, validation of follow-up requests and execution.
const SOL = 'So11111111111111111111111111111111111111112';
const USD = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', notation: 'compact', maximumSignificantDigits: 3,
});
const rows = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object') : [];
const caption = value => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 64) : '';
const readable = value => Number.isFinite(value) ? USD.format(value) : '—';
const validScale = n => Number.isInteger(n) && n >= 0 && n <= 255;

// Keep atomic amounts exact through the full Solana u64 range. Absence of a
// trustworthy mint scale means the input is explicitly in atomic units.
export function exitAmount(input, decimals) {
  const s = typeof input === 'string' ? input.trim() : '';
  if (!s || s.length > 278 || !/^(?:\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const places = validScale(decimals) ? decimals : 0;
  if (!places && s.includes('.')) return null;
  const [whole, fraction = ''] = s.split('.');
  const digits = fraction.replace(/0+$/, '');
  if (digits.length > places) return null;
  const raw = (whole + digits.padEnd(places, '0')).replace(/^0+/, '');
  return raw && raw.length <= 20 && BigInt(raw) < 2n ** 64n ? raw : null;
}

function displayAmount(raw, decimals) {
  if (!raw || exitAmount(raw, 0) !== raw) return '';
  if (!decimals) return raw;
  const s = raw.padStart(decimals + 1, '0');
  return (s.slice(0, -decimals) + '.' + s.slice(-decimals)).replace(/\.?0+$/, '');
}

function mintScale(data) {
  const check = rows(data.checks).find(c => c.field === 'decimals');
  if (check?.agree === false) return null;
  const scale = data.summary.decimals ?? data.summary.token?.decimals ?? check?.values?.solana;
  return validScale(scale) ? scale : null;
}

function exitSize(ctx, mint, decimals, prior = {}) {
  const {node, action} = ctx;
  const group = node('div', 'nx-trench-size');
  const label = node('label', null, decimals === null ? 'Position in raw units' : 'Position in tokens');
  const input = node('input');
  input.type = 'text';
  input.inputMode = decimals ? 'decimal' : 'numeric';
  input.required = true;
  input.maxLength = 278;
  input.autocomplete = 'off';
  input.placeholder = 'Enter amount';
  input.value = displayAmount(prior.amountRaw, decimals);
  const quote = action('Price My Exit', 'pb.solana.price_exit', () => {
    const amountRaw = exitAmount(input.value, decimals);
    input.setCustomValidity(amountRaw ? '' : decimals
      ? 'Use a positive token amount with up to ' + decimals + ' decimal places within the mint limit.'
      : 'Enter a whole number from 1 to 18446744073709551615.');
    if (!input.reportValidity() || !amountRaw) return null;
    const args = {tokenAddress: mint, amountRaw};
    if (Number.isInteger(prior.slippageBps) && prior.slippageBps >= 1 && prior.slippageBps <= 500) {
      args.slippageBps = prior.slippageBps;
    }
    return args;
  });
  input.addEventListener('input', () => input.setCustomValidity(''));
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) {
      event.preventDefault();
      quote.click();
    }
  });
  label.append(input);
  group.append(label, quote);
  if (decimals === null) group.append(node('small', null,
    ctx.toolId === 'pb.solana.token_safety' ? 'Decimals unconfirmed. Use the smallest token units.' :
      'Use the smallest units, or run Token Safety to check decimals.'));
  return group;
}

function followUps(ctx, mint, selected = false, poolAddress = null) {
  const {toolId, data, action, node, address} = ctx;
  const subject = data.subject ?? {};
  const holder = toolId === 'pb.solana.still_in' && address(subject.walletAddress);
  const controls = node('div', 'nx-trench-actions');
  const wrap = node('div', 'nx-trench-tools');
  const add = (label, id, args, primary = false) => {
    if (toolId !== 'pb.solana.' + id) controls.append(action(label, 'pb.solana.' + id, args, {primary}));
  };
  if (holder) add('Test a 60s delay', 'keep_up', {mode:'trader', tokenAddress:mint, walletAddress:holder, delaySeconds:60});
  if (mint !== SOL) add('Check This Call', 'check_call', {query:mint}, selected);
  add('Token Safety', 'token_safety', {tokenAddress:mint});
  // The holder playbook picks its own market for this mint. A discovery pool
  // may no longer be indexed when the user opens a historical receipt.
  if (mint !== SOL) add('Who’s Still In?', 'still_in', {tokenAddress:mint});
  add('Market Outlook', 'market_outlook', {tokenAddress:mint, timeframe:'15m'});
  if (poolAddress) add('Explain pool move', 'pool_move_explain', {poolAddress, lookbackHours:6});
  if (mint !== SOL) add('Find Fee-Paying Pools', 'fee_pools', {tokenAddress:mint});
  wrap.append(controls);
  if (mint !== SOL) wrap.append(exitSize(ctx, mint, selected ? null : mintScale(data), selected ? {} : subject));
  return wrap;
}

function chartPeriods({action, data, node, address}) {
  const s = data.subject ?? {};
  const coinId = typeof s.coinId === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(s.coinId) && s.coinId;
  const tokenAddress = s.network !== 'bitcoin' && s.market !== 'aggregated' && coinId !== 'bitcoin' && address(s.tokenAddress);
  if (!coinId && !tokenAddress) return null;
  const active = data.summary.timeframe ?? s.timeframe ?? '4h';
  const periods = node('div', 'nx-trench nx-trench--periods');
  periods.setAttribute('role', 'group');
  periods.setAttribute('aria-label', 'Market Outlook timeframe');
  periods.append(node('span', null, 'Timeframe'));
  for (const timeframe of tokenAddress ? ['15m', '1h', '4h', '1d'] : ['1h', '4h', '1d']) {
    // Keep a resolved Solana mint pinned even if its CoinGecko mapping changes.
    const button = timeframe === active ? node('button', 'nx-action', timeframe) :
      action(timeframe, 'pb.solana.market_outlook', {...(tokenAddress ? {tokenAddress} : {coinId}), timeframe});
    button.type = 'button';
    button.setAttribute('aria-pressed', String(timeframe === active));
    if (timeframe === active) button.disabled = true;
    periods.append(button);
  }
  return periods;
}

function resultLabel(row, kind) {
  if (kind === 'names') return row.mintVerified === true ? 'Mint found' : 'Unverified';
  if (kind === 'launch') return ['low','elevated','high'].includes(row.riskLevel)
    ? row.riskLevel[0].toUpperCase() + row.riskLevel.slice(1) : 'Unknown';
  return row.accepted === true ? 'Match' : row.accepted === false ? 'Rejected' : 'Unknown';
}

function rowStats({node, units, percent, data}, row, kind) {
  const details = node('div', 'nx-trench-evidence');
  const add = (label, value) => {
    if (value != null) details.append(node('span', null, label + ' ' + value));
  };
  if (kind === 'wave') {
    if (!row.unavailable) {
      if (Array.isArray(row.buyCounts) && row.buyCounts.length === 3 && row.buyCounts.every(Number.isFinite)) {
        const minutes = data.subject?.windowMinutes;
        const interval = Number.isInteger(minutes) && minutes > 0 ? minutes + ' min' : 'window';
        add('Buys per ' + interval + ' (oldest first)', row.buyCounts.join(' / '));
      }
      add('New buyers', units(row.newBuyers));
      add('Still holding', units(row.retainedBuyers));
    }
    if (row.historyLimited || row.unavailable || row.ambiguousFlow) add('Incomplete trade history', '');
    if (row.mayhem) add('Automated volume possible', '');
  } else if (kind === 'launch') {
    const a = row.activity;
    add('5m traders', units(a?.traders5m));
    if (Number.isFinite(a?.volume5mUsd)) add('5m volume', readable(a.volume5mUsd));
    add('5m price', percent(a?.priceChange5mPct));
    add('Pace', units(a?.volumePace, '×'));
    if (Number.isFinite(row.volume24hUsd)) add('24h volume', readable(row.volume24hUsd));
  }
  return details;
}

function select(node, label, options) {
  const control = node('select');
  control.setAttribute('aria-label', label);
  for (const [value, text] of options) {
    const option = node('option', null, text);
    option.value = value;
    control.append(option);
  }
  return control;
}

function terminal(ctx, source, kind) {
  const {node, address, shortAddress, action} = ctx;
  const entries = rows(source).map(row => {
    const mint = address(kind === 'launch' ? row.baseToken?.address : row.mint);
    return {
      row, mint, status:resultLabel(row, kind), liquidity:row.liquidityUsd ?? row.reserveUsd,
      label:caption(row.name ?? row.label) || (mint && shortAddress(mint)) || 'Unknown pool',
      venue:caption(row.dex ?? row.venue),
    };
  });
  if (!entries.length) return null;
  const root = node('section', 'nx-trench nx-trench--list');
  const head = node('div', 'nx-trench-head');
  const title = node('h2', null, 'Trenching Terminal');
  const count = node('span');
  count.setAttribute('role', 'status');
  head.append(title, count);
  const list = node('div', 'nx-trench-list');
  list.setAttribute('role','group');
  list.setAttribute('aria-label','Choose a pool');
  const selected = node('div', 'nx-trench-selected');
  const sorts = [
    ['source', 'Screen order'],
    ['liquidity', 'Liquidity', entry => entry.liquidity],
    ['buyers', 'New buyers', entry => entry.row.unavailable ? null : entry.row.newBuyers],
    ['traders', '5m traders', entry => entry.row.activity?.traders5m],
    ['volume', '5m volume', entry => entry.row.activity?.volume5mUsd],
    ['day', '24h volume', entry => entry.row.volume24hUsd],
  ].filter(([, , value]) => !value || entries.some(e => Number.isFinite(value(e))));
  const sort = select(node, 'Sort pools by', sorts);
  const filter = select(node, 'Filter results', [['', 'All results'], ...Array.from(new Set(entries.map(e=>e.status)), s=>[s,s])]);
  const toolbar = node('div', 'nx-trench-toolbar');
  toolbar.append(sort, filter);
  const header = node('div', 'nx-trench-row nx-trench-labels');
  const column = node('span');
  header.append(node('span', null, 'Pool'), column, node('span', null, kind === 'launch' ? 'Risk' : 'Screen'));
  root.append(head);
  if (entries.length > 1) root.append(toolbar);
  root.append(list, selected);
  let current;
  function choose(entry) {
    if (current === entry && selected.childElementCount) return;
    current = entry;
    selected.replaceChildren();
    for (const e of entries) e.button.setAttribute('aria-pressed', String(e === entry));
    if (!entry) {
      selected.append(node('p', null, kind === 'names' ? 'Select a pool to verify its exact mint.' : 'Select a pool to inspect the evidence.'));
      return;
    }
    const {row, mint, label} = entry;
    const identity = node('div', 'nx-trench-mint');
    identity.append(node('strong', null, label), node('code', null, mint ?? 'Mint unavailable'));
    selected.append(identity);
    if (kind === 'wave' && caption(row.reason)) selected.append(node('p', null, row.reason.slice(0, 240)));
    if (kind === 'launch') {
      const warning = rows(row.signals).find(s => ['critical','warning','unknown'].includes(s.severity) && caption(s.title));
      if (warning) selected.append(node('p', null, warning.title.slice(0, 240)));
    }
    const evidence = rowStats(ctx, row, kind);
    if (evidence.childElementCount) selected.append(evidence);
    if (!mint) return;
    if (kind === 'names') {
      if (mint !== SOL) selected.append(action('Check This Call', 'pb.solana.check_call', {query:mint}, {primary:true}));
    } else {
      selected.append(followUps(ctx, mint, true, address(row.poolAddress)));
    }
  }
  for (const e of entries) {
    const button = e.button = node('button', 'nx-trench-row');
    button.type = 'button';
    button.setAttribute('aria-pressed', 'false');
    const name = node('span');
    name.append(node('strong', null, e.label));
    name.append(node('small', null, [e.mint && shortAddress(e.mint),e.venue].filter(Boolean).join(' · ')));
    const result = node('span', 'nx-trench-status', e.status);
    if (e.status === 'High') result.classList.add('is-risk');
    if (e.status === 'Elevated' || e.status === 'Rejected') result.classList.add('is-watch');
    if (e.status === 'Match') result.classList.add('is-match');
    e.metric = node('span');
    button.append(name, e.metric, result);
    button.addEventListener('click', () => choose(e));
  }
  function refresh() {
    const visible = entries.filter(e => !filter.value || e.status === filter.value);
    const [key, title, value] = sorts.find(([key]) => key === sort.value) ?? sorts[0];
    const rank = e => Number.isFinite(value(e)) ? value(e) : -Infinity;
    if (value) visible.sort((a,b) => rank(b) - rank(a));
    column.textContent = value ? title : 'Liquidity';
    for (const e of visible) {
      const amount = value ? value(e) : e.liquidity;
      e.metric.textContent = key === 'buyers' || key === 'traders' ? ctx.units(amount) ?? '—' : readable(amount);
    }
    count.textContent = visible.length + ' of ' + entries.length;
    list.replaceChildren(header,...visible.map(e => e.button));
    if (!visible.includes(current)) choose(kind === 'names' ? null : visible[0]);
  }
  sort.addEventListener('change', refresh);
  filter.addEventListener('change', refresh);
  refresh();
  return root;
}

export function renderTrenching(ctx) {
  const {toolId, data, node, address} = ctx;
  if (!data?.summary || data.status === 'failed') return null;
  if (toolId === 'pb.solana.market_outlook') return chartPeriods(ctx);
  if (toolId === 'pb.solana.launch_triage') return terminal(ctx, data.summary.shortlist, 'launch');
  if (toolId === 'pb.solana.second_wave') return terminal(ctx, data.summary.pools, 'wave');
  if (toolId === 'pb.solana.check_call' && data.summary.resolution !== 'mint_matched') {
    return terminal(ctx, data.summary.candidates, 'names');
  }
  if (!['pb.solana.token_safety', 'pb.solana.still_in', 'pb.solana.price_exit', 'pb.solana.check_call'].includes(toolId)) return null;
  const mint = address(data.subject?.tokenAddress);
  if (!mint) return null;
  const root = node('section', 'nx-trench nx-trench--token');
  root.append(node('h2', null, 'Explore this token'), followUps(ctx, mint));
  return root;
}

export const trenchStyles = `
.nx-trench { min-width:0; display:grid; grid-template-columns:minmax(0,1fr); gap:12px; color:var(--ink); font-size:13px; font-variant-numeric:tabular-nums }
.nx-trench h2 { margin:0; font-size:14px; font-weight:600 }
.nx-trench-head, .nx-trench-toolbar, .nx-trench-evidence, .nx-trench-actions, .nx-trench--periods {
  display:flex; flex-wrap:wrap; align-items:center; gap:8px;
}
.nx-trench-head { justify-content:space-between; }
.nx-trench-head span, .nx-trench small, .nx-trench code, .nx-trench-evidence, .nx-trench--periods span { color:var(--soft); font-size:12px }
.nx-trench select, .nx-trench input {
  color:var(--ink); background:var(--panel); border:1px solid var(--line); border-radius:8px; font:inherit;
  padding:6px 8px; min-width:0; height:36px;
}
.nx-trench select { flex:1; cursor:pointer; }
.nx-trench-list { display:grid; border-block:1px solid var(--line); min-width:0; }
.nx-trench-row {
  display:grid; grid-template-columns:minmax(0,1fr) auto 72px; gap:8px; width:100%; padding:8px;
  text-align:right; align-items:center; border:none; background:var(--panel); color:inherit; font:inherit;
}
.nx-trench-row > :first-child { min-width:0; text-align:left; }
.nx-trench-row strong, .nx-trench-row small { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; display:block; }
.nx-trench-row strong, .nx-trench-mint strong { font-weight:600; }
.nx-trench-labels { color:var(--soft); font-size:12px; }
button.nx-trench-row { border-top:1px solid var(--line); cursor:pointer; }
.nx-trench-row:hover, .nx-trench-row[aria-pressed=true] { background:var(--panel-inset); }
.nx-trench-row[aria-pressed=true] { box-shadow:inset 2px 0 var(--ink); }
.nx-trench :is(select,input,button):focus-visible { outline:2px solid var(--ink); outline-offset:1px; z-index:1 }
.nx-trench-status { font-size:12px; font-weight:500 }
.nx-trench-status.is-risk { color:var(--negative); }
.nx-trench-status.is-match { color:var(--positive); }
.nx-trench-status.is-watch { color:var(--warn); }
.nx-trench-selected, .nx-trench-tools { display:grid; gap:12px; min-width:0; width:100%; justify-items:start; overflow-wrap:anywhere; }
.nx-trench-selected p { margin:0; }
.nx-trench-mint { display:grid; min-width:0; gap:2px; }
.nx-trench-mint code { user-select:all; }
.nx-trench-evidence { gap:4px 12px; }
.nx-trench-actions { width:100%; align-items:stretch; }
.nx-trench-actions button { flex:1 1 auto; white-space:normal; }
.nx-trench-size { display:flex; flex-wrap:wrap; gap:4px 8px; align-items:end; width:100% }
.nx-trench-size label { display:grid; flex:1 1 112px; gap:4px; min-width:0; font-size:12px; color:var(--soft); }
.nx-trench-size input { width:100%; font-size:14px; }
.nx-trench-size small { flex-basis:100%; }
.nx-trench--periods span { margin-right:auto; }
.nx-trench--periods button.nx-action[aria-pressed=true] { color:var(--panel); background:var(--ink); opacity:1; cursor:default; }
@media (pointer:coarse) {
  .nx-trench :is(select,input,button) { min-height:44px; }
  .nx-trench input { font-size:16px; }
}
@media(max-width:500px) {
  .nx-trench-actions button { min-width:0; flex:1 1 42%; }
  .nx-trench-actions button:last-child:nth-child(odd) { flex-basis:100%; }
}
@media(max-width:380px) {
  .nx-trench--periods { gap:4px; }
  .nx-trench--periods button.nx-action { padding-inline:8px; }
  .nx-trench-row { grid-template-columns:minmax(0,1fr) auto 64px; gap:4px; padding-inline:6px; }
}
`;
