import { mountAgentSetup } from './agent-setup.js';
import { createAgentsView } from './agents.js';
import { createGuardrails } from './guardrails.js';
import { mountReceiptCard } from './receipt-card.js';
import { bindToolPreview, forPlaybookShelf, matchesCatalogTool, providerMarks, renderToolFilters, renderToolCards, toolCatalogIcon } from './tool-catalog.js';

const $ = (id) => document.getElementById(id);
const workspacePreview = bindToolPreview();
const number = new Intl.NumberFormat('en-US');
const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const dayLabel = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const timestamp = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
const views = {
  start: ['Get started', 'Connect your agent and run your first Playbook.'],
  tools: ['Playbooks', 'Pick a Playbook, see its price, and run it for one cross-checked answer.'],
  agents: ['Agents', 'Coming in V2: connect TracePier and your chat app becomes a crypto agent.'],
  keys: ['API keys', 'Issue and revoke credentials for scripts and agents.'],
  wallet: ['Wallet', 'Add Solana USDC credit and review your top-ups.'],
  budgets: ['Budgets', 'Set spending limits for all requests on your account.'],
  approvals: ['Approvals', 'Decide the agent actions Guard sent to a person, and see what each agent key did.'], // V2; hidden in V1
  guardrails: ['Guardrails', 'Set the rules agents must pass, watch Playbooks on a schedule, and verify signed receipts.'],
  usage: ['Usage', 'Review your runs, their signed receipts, and provider calls.'],
  controls: ['Settings', 'Add your CoinGecko key, pause every key at once, send signed webhooks, and review the audit log.'],
};
const oldViews = { overview: 'start', activity: 'usage', billing: 'wallet', developer: 'agent-setup', resources: 'agent-setup' };
const statuses = {
  complete: 'Complete', partial: 'Partial', failed: 'Failed', abandoned: 'Abandoned', cancelled: 'Cancelled',
  running: 'Running', pending: 'Pending', expired: 'Expired', funded: 'Funded', active: 'Active', revoked: 'Revoked',
};
const state = { view: 'start', days: 7, metric: 'calls', category: '', keyFilter: 'active', runFilter: 'all' };
let epoch = 0;
let overviewRequest = 0;
let activityRequest = 0;
let paymentsRequest = 0;
let receiptRequest = 0;
let closeReceiptCard;
let keysRequest = 0;
let budgetRequest = 0;
let accessPending = false;
let catalogLoading;
let checkout;
let privyClient;
let privyEmail;
let privyAccessToken;
const catalogTool = (value) => /^[a-z0-9_.]{1,128}$/.test(value ?? '') ? value : undefined;
let accessTool = location.pathname === '/login' ? catalogTool(new URLSearchParams(location.search).get('tool')) : undefined;
const guardrails = createGuardrails({ accountApi, api, copyText, getEpoch: () => epoch });
const V1_HIDDEN_ITEMS = new Set(['webhook', 'webhooks', 'policy', 'watches', 'budget', 'balance', 'workspace-paused', 'approvals', 'agent-key']);
const agents = createAgentsView({
  accountApi, copyText, getEpoch: () => epoch, onChange: () => loadOverview(),
  isHidden: (item) => hiddenViews().has(item.target) || (v1() && V1_HIDDEN_ITEMS.has(item.id)) || (freeRuns() && ['balance', 'budget'].includes(item.id)),
});

function node(tag, text, className) {
  const output = document.createElement(tag);
  if (text != null) output.textContent = text;
  if (className) output.className = className;
  return output;
}

function link(text, href, className) {
  const output = node('a', text, className);
  output.href = href;
  return output;
}

function button(text, handler, className) {
  const output = node('button', text, className);
  output.type = 'button';
  output.addEventListener('click', handler);
  return output;
}

function time(value) {
  const when = new Date(value);
  const valid = value && Number.isFinite(when.getTime());
  const result = node('time', valid ? timestamp.format(when) : '—');
  if (valid) result.dateTime = when.toISOString();
  return result;
}

function money(micros) {
  return Number.isSafeInteger(micros) ? currency.format(micros / 1_000_000) : '—';
}

function status(value) {
  const tone = ['complete', 'funded', 'failed'].includes(value) ? value : 'neutral';
  return node('span', statuses[value] ?? 'Unknown', `dash-state is-${tone}`);
}

async function api(path, { method = 'GET', body, account, signal, idempotencyKey } = {}) {
  const headers = { 'X-TracePier-Client': 'dashboard' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (account) headers['X-TracePier-Account'] = account;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const response = await fetch(path, {
    method, headers, signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return null;
  const output = await response.json().catch(() => null);
  if (!response.ok || output === null) {
    const error = new Error(output?.error?.message ?? 'TracePier could not complete this request.');
    error.status = response.status;
    error.code = output?.error?.code;
    throw error;
  }
  return output;
}

function note(target, message, action) {
  const text = node('p', message, 'dash-empty');
  if (action) text.append(action);
  $(target).replaceChildren(text);
}

function detailList(items) {
  const list = node('dl', null, 'dash-inline-meta');
  for (const [title, value] of items) {
    const row = node('div');
    row.append(node('dt', title));
    const cell = node('dd');
    cell.append(value ?? '—');
    row.append(cell);
    list.append(row);
  }
  return list;
}

function table(headers, entries, ariaLabel) {
  const wrap = node('div', null, 'dash-table-wrap');
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', ariaLabel);
  const table = node('table', null, 'dash-table');
  table.setAttribute('aria-label', ariaLabel);
  const top = table.createTHead().insertRow();
  for (const label of headers) {
    const header = node('th', label);
    header.scope = 'col';
    top.append(header);
  }
  const body = table.createTBody();
  for (const row of entries) {
    const item = body.insertRow();
    for (const value of row) item.insertCell().append(value ?? '—');
  }
  wrap.append(table);
  return wrap;
}

function privySettings() {
  return state.health?.customerAccess?.privy;
}

function showPrivyForm(step, { focus = false } = {}) {
  for (const form of ['email', 'code', 'link', 'wallet']) $(`privy-${form}-form`).hidden = step !== form;
  $('privy-methods').hidden = step !== 'email';
  $('access-description').hidden = step !== 'email';
  $('access-message').textContent = '';
  $('privy-code').value = '';
  $('privy-legacy-password').value = '';
  if (step === 'email') {
    privyEmail = undefined;
    privyAccessToken = undefined;
    $('privy-code-help').textContent = '';
  }
  if (focus) $({ link: 'privy-legacy-password', wallet: 'privy-wallet-title' }[step] ?? `privy-${step}`).focus();
}

function loadPrivyClient() {
  privyClient ??= import('/privy-sign-in.js')
    .then(({ createPrivySignIn }) => createPrivySignIn(privySettings()))
    .catch(() => {
      privyClient = undefined;
      throw new Error('Privy is unavailable. Try signing in again shortly.');
    });
  return privyClient;
}

async function completePrivySignIn(body) {
  const { customer } = await api('/v1/customer/privy/session', { method: 'POST', body });
  privyAccessToken = undefined;
  privyEmail = undefined;
  for (const step of ['email', 'code', 'link']) $(`privy-${step}-form`).reset();
  if (accessTool) {
    openAccessTool();
    return;
  }
  showAccount(customer);
  $('view-title').focus();
}

function openAccessTool() {
  if (accessTool === 'trench') return location.replace('/investigate?live=1&mode=trench');
  if (accessTool === 'investigate') return location.replace('/investigate?live=1');
  location.replace(`/${accessTool.startsWith('pb.') ? 'playbooks' : 'tools'}?${new URLSearchParams({ tool: accessTool })}`);
}

async function exchangePrivyToken(client, accessToken) {
  try {
    await completePrivySignIn({ accessToken });
  } catch (error) {
    if (error.code === 'PRIVY_LINK_REQUIRED') {
      privyAccessToken = accessToken;
      showAccess('form');
      showPrivyForm('link', { focus: true });
      return;
    }
    client.signOut().catch(() => {});
    showPrivyForm('email', { focus: true });
    throw error;
  }
}

function showAccess(mode, title, copy) {
  const checking = mode === 'loading';
  document.body.classList.toggle('is-access', !checking);
  document.title = checking && location.pathname === '/dashboard' ? 'Dashboard · TracePier' : 'Sign in · TracePier';
  $('dashboard-main').classList.remove('is-signed-in');
  $('skip-dashboard').href = '#dashboard-main';
  $('access-screen').hidden = checking;
  $('account-workspace').hidden = true;
  $('access-loading').hidden = !checking;
  $('access-forms').hidden = mode !== 'form';
  $('access-local').hidden = mode === 'form' || mode === 'loading';
  $('local-console-link').hidden = mode !== 'local';
  $('availability-title').textContent = title ?? 'Local mode';
  $('availability-copy').textContent = copy ?? 'This instance uses your local provider configuration. Open local tools to run a request.';
  $('retry-availability').hidden = mode !== 'unavailable';
  $('page-status').textContent = mode === 'form' ? 'Sign in to your TracePier account.' : (title ?? 'Checking dashboard availability.');
}

function resetKeyDialog() {
  $('issued-value').value = '';
  $('issued-key').hidden = true;
  $('issued-copy').textContent = 'Copy key';
  $('key-form').hidden = false;
  $('key-form').reset();
  $('key-dialog-title').textContent = 'Create API key';
  $('key-form-error').textContent = '';
  $('agent-limits').hidden = true;
}

function endSession({ recheck = false } = {}) {
  epoch += 1;
  Object.assign(state, {
    customer: undefined, overview: undefined, runs: undefined, topups: undefined, payment: undefined,
    keys: undefined, budgets: undefined, pendingRevoke: undefined, days: 7, metric: 'calls', category: '', keyFilter: 'active', runFilter: 'all',
  });
  for (const id of ['receipt-dialog', 'payment-dialog', 'key-dialog', 'revoke-dialog']) if ($(id).open) $(id).close();
  $('research-starters')?.remove();
  for (const id of ['receipt-content', 'payment-details', 'activity-runs', 'usage-chart', 'payment-list', 'key-list', 'policy-rules', 'watch-list']) $(id).replaceChildren();
  for (const id of ['sidebar-balance', 'metric-calls', 'metric-runs', 'metric-spend', 'billing-balance', 'billing-reserved']) $(id).textContent = '—';
  for (const id of ['verify-payment', 'topup-form', 'budget-form', 'privy-email-form', 'privy-code-form', 'privy-link-form', 'policy-form', 'watch-form', 'verify-form']) $(id).reset();
  for (const id of ['account-message', 'billing-message', 'budget-error', 'budget-status', 'revoke-error', 'policy-error', 'policy-status', 'watch-error', 'watch-count', 'verify-error', 'verify-status']) $(id).textContent = '';
  guardrails.reset();
  $('usage-days').value = '7';
  for (const control of document.querySelectorAll('[data-run-filter]')) control.setAttribute('aria-pressed', String(control.dataset.runFilter === 'all'));
  workspacePreview.close();
  $('workspace-search').value = '';
  for (const control of document.querySelectorAll('[data-metric]')) control.setAttribute('aria-pressed', String(control.dataset.metric === 'calls'));
  for (const control of document.querySelectorAll('[data-key-filter]')) control.setAttribute('aria-pressed', String(control.dataset.keyFilter === 'active'));
  resetKeyDialog();
  renderBudgetForm();
  if (recheck) return;
  if (location.pathname !== '/login') history.replaceState(null, '', '/login');
  showAccess('form');
  showPrivyForm('email');
}

async function accountApi(path, options) {
  const generation = epoch;
  try {
    return await api(path, { ...options, account: state.customer?.id });
  } catch (error) {
    if ((error.status === 401 || error.code === 'DASHBOARD_ACCOUNT_CHANGED') && state.customer && generation === epoch) {
      endSession();
      $('access-message').textContent = error.code === 'DASHBOARD_ACCOUNT_CHANGED' ? error.message : 'Your session ended. Sign in again to continue.';
      $('privy-email').focus();
    }
    throw error;
  }
}

function showAccount(customer) {
  state.customer = customer;
  if (location.pathname === '/login') history.replaceState(null, '', `/dashboard${location.hash}`);
  document.body.classList.remove('is-access');
  document.title = 'Dashboard · TracePier';
  $('dashboard-main').classList.add('is-signed-in');
  $('skip-dashboard').href = '#view-title';
  $('access-screen').hidden = true;
  $('access-loading').hidden = true;
  $('account-workspace').hidden = false;
  $('page-status').textContent = 'Personal workspace loaded.';
  $('customer-name').textContent = customer.name || 'Personal account';
  $('customer-email').textContent = customer.email || 'Account';
  $('customer-email').title = customer.email || '';
  $('account-avatar').textContent = (customer.name?.trim() || 'C').slice(0, 1).toUpperCase();
  $('chart-spend').hidden = !prepaid();
  const funding = state.health.customerAccess.topups;
  $('funding-unavailable').hidden = Boolean(funding);
  if (funding) {
    const devnet = funding.network === 'devnet';
    $('funding-network').textContent = devnet ? 'Solana devnet · Test USDC' : 'Solana mainnet · USDC';
    $('topup-limits').textContent = `${money(funding.minMicros).slice(1)}–${money(funding.maxMicros).slice(1)} USDC per top-up.${devnet ? ' Switch your wallet to devnet before sending.' : ''}`;
  }
  renderReadiness();
  showView();
  showOAuthConsent();
}

// MCP sign-in: /oauth/authorize sends the person here with ?oauth=<request>. They choose what the client gets.
async function showOAuthConsent() {
  const requestId = new URLSearchParams(location.search).get('oauth');
  if (!requestId || !/^[a-f0-9-]{36}$/.test(requestId)) return;
  state.oauthRequest = requestId;
  try {
    const { request } = await accountApi(`/v1/customer/oauth/requests/${encodeURIComponent(requestId)}`);
    $('oauth-copy').textContent = `${request.clientName} wants to use TracePier for this workspace. It will get a key, and you will return to ${request.redirectHost}.`;
    $('oauth-error').textContent = '';
    // Agent-key limits and approvals are V2: V1 keeps the agent key's scopes but sets no limits.
    $('oauth-limits').hidden = v1() || document.querySelector('input[name="oauth-kind"]:checked')?.value !== 'agent';
    $('oauth-dialog').showModal();
  } catch (error) {
    $('account-message').textContent = error.message;
    clearOAuthRequest();
  }
}

function clearOAuthRequest() {
  state.oauthRequest = null;
  const url = new URL(location.href);
  url.searchParams.delete('oauth');
  history.replaceState(null, '', url);
}

async function decideOAuth(body) {
  const requestId = state.oauthRequest;
  if (!requestId) return;
  const { redirect } = await accountApi(`/v1/customer/oauth/requests/${encodeURIComponent(requestId)}`, { method: 'POST', body });
  clearOAuthRequest();
  location.assign(redirect);
}

function prepaid() {
  return state.health?.billing === 'prepaid';
}

function activeKey(key) {
  return !key.revokedAt && (!key.expiresAt || Date.parse(key.expiresAt) > Date.now());
}

function toolEntry(toolId) {
  return `/console?tool=${encodeURIComponent(toolId)}`;
}

function renderReadiness() {
  const keys = state.keys;
  const count = keys?.filter(activeKey).length;
  const keyReady = count > 0;
  let walletReady = (state.overview?.balance?.availableMicros ?? 0) > 0;
  const funded = walletReady || (state.overview?.balance?.reservedMicros ?? 0) > 0;
  const activeExample = $('step-tool-action');
  $('step-key-copy').textContent = keyReady ? `${number.format(count)} active ${count === 1 ? 'key' : 'keys'} available.` : 'Generate a key for your scripts and agents.';
  $('step-key-action').textContent = keyReady ? 'Manage keys' : 'Create key';
  if (freeRuns()) {
    // The free beta uses this step to connect the agent.
    walletReady = true;
    $('step-wallet-title').textContent = 'Connect your agent';
    $('step-wallet-copy').textContent = 'Add TracePier to your chat app or agent. Live Playbook runs are free during the beta.';
    $('step-wallet-action').textContent = 'Set up';
    $('step-wallet-action').href = '#agent-setup';
  } else {
    $('step-wallet-copy').textContent = funded ? `${money(state.overview.balance.availableMicros)} available in your wallet.` : 'Add Solana USDC credit to pay for Playbook runs.';
  }
  $('step-tool-copy').textContent = keyReady && walletReady ? 'Choose a Playbook, enter its inputs, then review the quote.' : 'Pick a Playbook and get one cross-checked answer.';
  for (const action of [$('step-key-action'), $('step-wallet-action'), activeExample]) action.classList.remove('button-dark');
  (keyReady ? walletReady ? activeExample : $('step-wallet-action') : $('step-key-action')).classList.add('button-dark');
  const funding = Boolean(state.health?.customerAccess?.topups);
  const accountBased = state.customer?.authProvider === 'privy';
  $('topup-form').hidden = !funding || (accountBased && !keyReady);
  $('funding-key-needed').hidden = !funding || !accountBased || !keys || keyReady;
  const hint = $('tool-readiness');
  hint.hidden = !accountBased || !keys || !state.overview || (keyReady && walletReady);
  if (!hint.hidden) hint.replaceChildren(keyReady ? 'Add credit before running a tool. ' : 'Create an API key before running a tool. ',
    link(keyReady ? 'Open wallet' : 'Manage keys', keyReady ? '#wallet' : '#keys', 'dash-font-link'));
  renderResearchStarters();
}

// V1 (a Playbooks-only gateway) hides Guardrails and the Settings cards for webhooks, the kill switch, and the
// audit log. The workspace budget stays hidden while live runs are free.
const v1 = () => state.health?.features?.catalog === 'playbooks';
const freeRuns = () => Boolean(state.health?.features?.freeRuns);
const canRunResearch = () => v1() && freeRuns() && Boolean(state.customer?.id && state.customer.authProvider === 'privy' && state.keys?.some(activeKey));
// When live runs use TracePier's own CoinGecko access, V1 has nothing left in Settings to manage.
const coinGeckoManaged = () => Boolean(state.health?.features?.coinGeckoManaged);
function hiddenViews() {
  const hidden = new Set();
  if (v1()) for (const view of ['guardrails', 'approvals']) hidden.add(view);
  if (v1() && coinGeckoManaged()) hidden.add('controls');
  if (freeRuns()) hidden.add('budgets');
  return hidden;
}

function showView({ focus = false } = {}) {
  if (!state.customer) return;
  const receiptId = /^#usage\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(location.hash)?.[1];
  const requested = receiptId ? 'usage' : location.hash.slice(1);
  const view = Object.hasOwn(oldViews, requested) ? oldViews[requested] : requested;
  const connectAgent = view === 'agent-setup';
  const hidden = hiddenViews();
  state.view = Object.hasOwn(views, view) && !hidden.has(view) ? view : 'start';
  const [title, description] = state.view === 'controls' && v1()
    ? ['Settings', 'Add your own CoinGecko key. Live runs that read CoinGecko then use your key.']
    : views[state.view];
  $('view-title').textContent = title;
  $('view-description').textContent = state.view === 'wallet' && freeRuns()
    ? 'View your balance and add optional credit with Solana Pay. All Playbooks are free during the beta.'
    : description;
  for (const id of ['kill-card', 'webhook-card', 'audit-card']) $(id).hidden = v1();
  for (const tab of document.querySelectorAll('[data-view]')) {
    tab.hidden = hidden.has(tab.dataset.view);
    const current = tab.dataset.view === state.view;
    if (current) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
    $(`view-${tab.dataset.view}`).hidden = !current;
  }
  $('create-key-button').hidden = state.view !== 'keys';
  $('refresh-dashboard').hidden = !['keys', 'wallet', 'usage', 'budgets', 'guardrails', 'approvals', 'controls'].includes(state.view);
  $('account-message').textContent = '';
  if (connectAgent) {
    if (view !== requested) history.replaceState(null, '', '#agent-setup');
    $('agent-setup').focus({ preventScroll: true });
    $('agent-setup').scrollIntoView();
  } else if (focus) {
    window.scrollTo(0, 0);
    $('view-title').focus({ preventScroll: true });
  }
  const refreshed = refreshView();
  if (receiptId) showReceipt(receiptId, undefined, refreshed);
}

async function refreshView(force = false) {
  const work = [];
  if (force || !state.overview) work.push(loadOverview());
  if (force || !state.keys) work.push(loadKeys());
  if (state.view === 'tools') work.push(loadCatalog());
  if (state.view === 'wallet' && (force || !state.topups)) work.push(loadPayments());
  if (state.view === 'usage' && (force || !state.runs)) work.push(loadRuns());
  if (state.view === 'budgets' && (force || !state.budgets)) work.push(loadBudgets());
  if (state.view === 'guardrails') work.push(guardrails.load(force));
  if (state.view === 'approvals') work.push(agents.loadApprovals());
  if (state.view === 'controls') work.push(agents.loadControls());
  work.push(agents.loadAttention());
  await Promise.all(work);
}

async function loadOverview() {
  const generation = epoch;
  const request = ++overviewRequest;
  const current = () => request === overviewRequest && generation === epoch;
  $('overview-usage').setAttribute('aria-busy', 'true');
  $('refresh-dashboard').disabled = true;
  try {
    const data = await accountApi(`/v1/customer/overview?days=${state.days}`);
    if (!current()) return;
    state.overview = data;
    renderOverview();
  } catch (error) {
    if (!current()) return;
    note('usage-chart', error.message);
    $('account-message').textContent = error.message;
  } finally {
    if (request === overviewRequest) {
      $('overview-usage').setAttribute('aria-busy', 'false');
      $('refresh-dashboard').disabled = false;
    }
  }
}

function renderBalance(balance) {
  const available = money(balance?.availableMicros);
  $('sidebar-balance').textContent = available;
  $('billing-balance').textContent = available;
  $('billing-reserved').textContent = money(balance?.reservedMicros);
}

function renderOverview() {
  const { usage, balance, activity, signupCredit } = state.overview;
  renderBalance(balance);
  $('billing-signup-credit-row').hidden = !signupCredit;
  $('billing-signup-credit').textContent = money(signupCredit?.amountMicros);
  $('metric-calls').textContent = number.format(activity.totals.attemptedProviderCalls);
  $('metric-runs').textContent = number.format(activity.totals.runs);
  $('metric-window').textContent = `Last ${activity.window.days} days · UTC`;
  $('metric-spend').textContent = prepaid() ? money(activity.totals.chargedMicros) : '—';
  $('metric-reserved').textContent = usage?.limit != null ? `${number.format(usage.used)} of ${number.format(usage.limit)} calls this month` : 'Counted attempts';
  renderChart();
  renderReadiness();
}

function renderChart() {
  if (!state.overview) return;
  const target = $('usage-chart');
  const metric = state.metric === 'calls' ? 'attemptedProviderCalls' : 'chargedMicros';
  const format = state.metric === 'calls' ? (amount) => number.format(amount) : money;
  const datapoints = state.overview.activity.daily;
  const peak = Math.max(0, ...datapoints.map((point) => point[metric]));
  if (!peak) {
    target.replaceChildren(node('p', state.metric === 'calls' ? 'No provider calls in this period.' : 'No settled charges in this period.', 'dash-muted'));
    return;
  }
  const plot = node('div', null, 'dash-plot');
  plot.setAttribute('aria-hidden', 'true');
  const axis = node('div', null, 'dash-y-axis');
  const middle = Math.floor(peak / 2);
  axis.append(node('span', format(peak)), node('span', middle ? format(middle) : ''), node('span', format(0)));
  const bars = node('div', null, 'dash-bars');
  const dateText = (datum) => dayLabel.format(new Date(`${datum.date.slice(0, 10)}T00:00:00Z`));
  for (const datum of datapoints) {
    const slot = node('div', null, 'dash-bar-slot');
    const bar = node('span', null, 'dash-bar-mark');
    bar.style.setProperty('--bar-size', `${Math.max(0, datum[metric] / peak) * 100}%`);
    slot.title = `${dateText(datum)} UTC · ${format(datum[metric])}`;
    slot.append(bar);
    bars.append(slot);
  }
  const dates = node('div', null, 'dash-x-axis');
  dates.append(node('span', dateText(datapoints[0])), node('span', dateText(datapoints.at(-1))));
  plot.append(axis, bars, dates);
  const detail = node('details', null, 'dash-chart-data');
  const label = state.metric === 'calls' ? 'Provider calls' : 'Spend';
  detail.append(node('summary', 'View data by day'), table(['Date (UTC)', label], datapoints.map((point) => [dateText(point), format(point[metric])]), 'Daily usage data'));
  target.replaceChildren(plot, detail);
}

function renderRuns(target, runs, label) {
  if (!runs.length) {
    note(target, prepaid() ? 'No runs yet.' : 'Run receipts are available on prepaid accounts.', link('Browse skills', '#tools', 'dash-font-link'));
    return;
  }
  const rows = runs.map((run) => {
    const id = run.toolId;
    const title = run.toolName || state.catalog?.tools.find((entry) => entry.id === id)?.name || id || 'Data run';
    const tool = /^[-.\w]{1,128}$/.test(id ?? '') ? link(title, toolEntry(id), 'dash-run-name') : node('span', title);
    const started = time(run.startedAt ?? run.createdAt);
    const actualSources = [...new Set((run.usage?.attempts ?? []).map(({ provider }) => provider).filter(Boolean))];
    const sources = actualSources.length ? actualSources : (run.plan?.requirements?.providers ?? []);
    const response = Number.isInteger(run.httpStatus) ? node('span', String(run.httpStatus), 'dash-run-response') : '—';
    if (typeof response !== 'string') response.dataset.tone = run.httpStatus < 300 ? 'success' : 'error';
    return [
      sources.length ? providerMarks(sources, { label: true }) : '—', tool, status(run.status), response, started,
      node('span', money(run.billing?.chargedMicros ?? run.chargedMicros), 'dash-num'),
      button('Receipt', () => showReceipt(run.id), 'dash-row-action'),
    ];
  });
  const history = table(['Sources', 'Tool', 'Status', 'Response', 'Started', 'Cost', 'Details'], rows, label);
  history.classList.add('dash-run-table');
  $(target).replaceChildren(history);
}

async function loadRuns() {
  const request = ++activityRequest;
  const generation = epoch;
  if (!prepaid()) {
    renderRuns('activity-runs', [], 'Run history');
    $('activity-count').textContent = '';
    return;
  }
  $('activity-runs').setAttribute('aria-busy', 'true');
  $('refresh-history').disabled = true;
  try {
    const { runs } = await accountApi('/v1/runs?limit=30');
    if (request !== activityRequest || generation !== epoch) return;
    state.runs = runs;
    renderRunHistory();
  } catch (error) {
    if (request === activityRequest && generation === epoch) note('activity-runs', error.message);
  } finally {
    if (request === activityRequest) {
      $('activity-runs').setAttribute('aria-busy', 'false');
      $('refresh-history').disabled = false;
    }
  }
}

function renderRunHistory() {
  const runs = state.runs ?? [];
  const filtered = state.runFilter === 'all' ? runs : runs.filter((run) => run.status === state.runFilter);
  $('activity-count').textContent = runs.length === 30 && state.runFilter === 'all'
    ? 'Latest 30 runs' : `${filtered.length} ${filtered.length === 1 ? 'run' : 'runs'}`;
  if (state.runFilter !== 'all' && !filtered.length) {
    note('activity-runs', 'No recent runs match this status.');
    return;
  }
  renderRuns('activity-runs', filtered, 'Run history');
}

async function loadKeys() {
  const generation = epoch;
  const request = ++keysRequest;
  $('key-list').setAttribute('aria-busy', 'true');
  try {
    const { keys } = await accountApi('/v1/customer/keys');
    if (request !== keysRequest || generation !== epoch) return;
    state.keys = keys;
    renderKeys();
    renderReadiness();
  } catch (error) {
    if (request === keysRequest && generation === epoch) note('key-list', error.message);
  } finally {
    if (request === keysRequest) $('key-list').setAttribute('aria-busy', 'false');
  }
}

function renderKeys() {
  const filterInactive = state.keyFilter === 'inactive';
  const keys = (state.keys ?? []).filter((key) => activeKey(key) !== filterInactive);
  if (!keys.length) {
    note('key-list', filterInactive ? 'Expired or revoked keys will appear here.' : 'Create an API key to connect a client or run your first tool.');
    return;
  }
  const entries = keys.map((key) => {
    const access = node('span', null, 'dash-key-access');
    access.append(node('strong', `${key.kind === 'agent' ? 'Agent' : 'Secret'} key`));
    if (key.kind === 'agent') {
      const limits = [key.dailyActionLimitMicros != null && `${money(key.dailyActionLimitMicros)}/day`, key.approvalAboveMicros != null && `ask above ${money(key.approvalAboveMicros)}`].filter(Boolean);
      access.append(node('small', limits.length ? limits.join(' · ') : 'No action limit'));
    }
    let actions;
    if (!activeKey(key)) actions = status(key.revokedAt ? 'revoked' : 'expired');
    else {
      actions = node('div', null, 'dash-row-actions');
      if (key.pausedAt) actions.append(node('span', 'Paused', 'dash-state is-failed'));
      actions.append(
        button(key.pausedAt ? 'Resume' : 'Pause', (event) => updateKey(key, { paused: !key.pausedAt }, event.currentTarget), 'dash-row-action'),
        button('Revoke', () => showRevoke(key), 'dash-row-action dash-revoke'),
      );
    }
    return [key.label, node('code', key.maskedKey), access, key.expiresAt ? time(key.expiresAt) : 'Never', key.lastUsedAt ? time(key.lastUsedAt) : 'Never', actions];
  });
  $('key-list').replaceChildren(table(['Label', 'Key', 'Access', 'Expires', 'Last used', 'Status'], entries, filterInactive ? 'Inactive API keys' : 'Active API keys'));
}

async function updateKey(key, body, control) {
  const generation = epoch;
  control.disabled = true;
  try {
    await accountApi(`/v1/customer/keys/${encodeURIComponent(key.id)}`, { method: 'PUT', body });
    if (generation === epoch) await loadKeys();
  } catch (error) {
    if (generation === epoch) $('account-message').textContent = error.message;
    control.disabled = false;
  }
}

function showRevoke(key) {
  state.pendingRevoke = key.id;
  $('revoke-copy').textContent = `Requests using “${key.label}” will lose access immediately.`;
  $('revoke-error').textContent = '';
  $('revoke-dialog').showModal();
}

async function loadCatalog() {
  if (state.catalog) return renderCatalog();
  if (catalogLoading) return catalogLoading;
  catalogLoading = (async () => {
    const target = $('workspace-tool-list');
    target.setAttribute('aria-busy', 'true');
    try {
      state.catalog = await api('/v1/tools');
      renderCatalog();
    } catch (error) {
      const retry = button('Retry catalog', loadCatalog, 'button');
      target.replaceChildren(node('p', error.message, 'dash-empty'), retry);
    } finally {
      target.setAttribute('aria-busy', 'false');
      catalogLoading = undefined;
    }
  })();
  return catalogLoading;
}

function renderCatalog() {
  if (!state.catalog) return;
  renderResearchStarters();
  const { desks } = state.catalog;
  const categories = desks ?? state.catalog.categories;
  const tools = forPlaybookShelf(state.catalog.tools, desks);
  const search = $('workspace-search').value;
  const matches = tools.filter((tool) => matchesCatalogTool(tool, search));
  renderToolFilters($('tool-categories'), categories, matches, state.category, (category) => {
    state.category = category;
    renderCatalog();
  }, desks ? 'All Playbooks' : 'All skills');
  const filtered = state.category ? matches.filter((tool) => tool.category === state.category) : matches;
  $('tool-result-count').textContent = `${number.format(filtered.length)} ${desks ? (filtered.length === 1 ? 'Playbook' : 'Playbooks') : (filtered.length === 1 ? 'tool' : 'tools')}`;
  if (!filtered.length) {
    note('workspace-tool-list', 'No tools match this search.');
    return;
  }
  renderToolCards($('workspace-tool-list'), filtered, { onSelect: (id) => {
    const tool = filtered.find((entry) => entry.id === id);
    const url = `/console?${new URLSearchParams({ tool: id, run: '1' })}`;
    workspacePreview.show(tool, tool.access !== 'unavailable' ? link('Try this tool', url, 'button button-dark') : undefined);
  } });
}

async function loadBudgets() {
  const generation = epoch;
  const request = ++budgetRequest;
  $('budget-form').setAttribute('aria-busy', 'true');
  try {
    const data = await accountApi('/v1/customer/budgets');
    if (request !== budgetRequest || generation !== epoch) return;
    state.budgets = data;
    renderBudgetForm();
    $('budget-error').textContent = '';
  } catch (error) {
    if (request === budgetRequest && generation === epoch) {
      $('budget-error').textContent = error.message;
      renderBudgetForm();
    }
  } finally {
    if (request === budgetRequest) $('budget-form').setAttribute('aria-busy', 'false');
  }
}

function renderBudgetForm() {
  const budgets = state.budgets;
  const form = $('budget-form');
  const controls = [
    { enabled: $('daily-enabled'), amount: $('daily-limit'), limit: budgets?.dailyLimitMicros },
    { enabled: $('per-call-enabled'), amount: $('per-call-limit'), limit: budgets?.perCallLimitMicros },
  ];
  for (const { enabled, amount, limit } of controls) {
    enabled.checked = limit != null;
    enabled.disabled = !budgets;
    amount.disabled = !enabled.checked;
    amount.required = enabled.checked;
    amount.value = limit == null ? '' : String(limit / 1_000_000);
  }
  form.querySelector('[type="submit"]').disabled = !budgets;
  const day = budgets?.day;
  $('daily-progress').hidden = !day || budgets.dailyLimitMicros == null;
  $('daily-usage').textContent = day ? `${money(day.spentMicros)} spent · ${money(day.heldMicros)} held` : '';
  if (day?.remainingMicros != null) {
    $('daily-usage').textContent += ` · ${money(day.remainingMicros)} left`;
    $('daily-progress').max = Math.max(1, budgets.dailyLimitMicros);
    $('daily-progress').value = Math.min($('daily-progress').max, day.spentMicros + day.heldMicros);
  }
}

function renderResearchStarters() {
  const existing = $('research-starters');
  if (!state.catalog || !canRunResearch()) return existing?.remove();
  if (existing) return;
  const starters = [
    ['Trenching Terminal', 'pb.solana.launch_triage', { focus: 'traders5m' }],
    ['Meteora LP Workbench', 'pb.solana.fee_pools', {}],
  ];
  const row = node('div', null, 'dash-action-row dash-research');
  row.id = 'research-starters';
  for (const [label, playbookId, args] of starters) {
    const tool = state.catalog.tools.find(entry => entry.id === playbookId);
    if (tool?.access === 'unavailable' || tool?.pricing?.maxCostMicros !== 0) continue;
    const starter = { playbookId, arguments: args, maxCostMicros: 0 };
    row.append(button('Run ' + label, () => showReceipt(null, starter), 'button'));
  }
  if (!row.childElementCount) return;
  row.append(node('span', 'Free live checks use provider quota', 'dash-muted'));
  $('tool-readiness').after(row);
}

async function showReceipt(id, starter, refreshed) {
  const request = ++receiptRequest;
  const generation = epoch;
  const dialog = $('receipt-dialog');
  const root = $('receipt-content');
  const current = () => request === receiptRequest && generation === epoch && dialog.open;
  closeReceiptCard?.();
  closeReceiptCard = undefined;
  root.replaceChildren(node('p', starter ? 'Checking live data…' : 'Loading receipt…'));
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  async function runPlaybook(body, idempotencyKey, signal) {
    if (!current() || !canRunResearch()) throw new Error('Reconnect to run a free Playbook.');
    const response = await accountApi('/v1/playbooks/run', { method: 'POST', idempotencyKey, body, signal });
    if (generation === epoch) {
      void loadOverview();
      if (state.view === 'usage') void loadRuns();
      else state.runs = undefined;
    }
    return response;
  }
  try {
    const { run } = starter ? await runPlaybook(starter, crypto.randomUUID()) : await accountApi(`/v1/runs/${encodeURIComponent(id)}`);
    // On a direct receipt link the account's key list can arrive after the receipt.
    if (!state.keys) await refreshed;
    if (!current()) return;
    const section = node('div', null, 'dash-receipt-data');
    root.replaceChildren(section);
    let displayed;
    function selectReceipt(selected) {
      if (!current() || displayed === selected) return;
      displayed = selected;
      dialog.scrollTop = 0;
      if (location.hash.startsWith('#usage/')) history.replaceState(null, '', '#usage/' + encodeURIComponent(selected.id));
      renderReceiptDetails(selected, section, () => current() && displayed === selected);
    }
    selectReceipt(run);
    if (run.result?.data?.playbook) closeReceiptCard = mountReceiptCard(root, run, {
      runPlaybook: canRunResearch() ? runPlaybook : undefined,
      onReceipt: selectReceipt,
    });
  } catch (error) {
    if (current()) root.replaceChildren(node('p', error.message, 'dash-message'));
  }
}

function renderReceiptDetails(run, root, current) {
  const list = detailList([
    ['Run ID', run.id], ['Tool', run.toolName ?? run.toolId], ['State', status(run.status)], ['Started', time(run.startedAt)],
    ['Finished', time(run.finishedAt)], ['Charged', money(run.billing?.chargedMicros)], ['Maximum quoted', money(run.billing?.maxCostMicros)],
    ['Provider calls', `${number.format(run.usage?.attemptedProviderCalls ?? 0)} of ${number.format(run.usage?.maxProviderCalls ?? 0)}`],
  ]);
  root.replaceChildren(list);
  if (run.usage?.attempts?.length) {
    const attempts = node('ul');
    for (const attempt of run.usage.attempts) attempts.append(node('li', [attempt.provider, attempt.operation, attempt.status].filter(Boolean).join(' · ')));
    root.append(node('h3', 'Provider attempts'), attempts);
  }
  // Extras create their own sections synchronously and fill in the history comparison when it arrives.
  void guardrails.renderReceiptExtras(run, root, current);
  if (run.result != null) {
    const details = node('details');
    details.append(node('summary', 'View response JSON'), node('pre', JSON.stringify(run.result, null, 2)));
    root.append(details);
  } else if (run.resultOmitted) {
    root.append(node('p', 'This receipt is available without the response body.', 'dash-muted'));
  }
}

async function loadPayments() {
  const request = ++paymentsRequest;
  const generation = epoch;
  if (!state.health.customerAccess.topups) {
    note('payment-list', 'This gateway does not provide online top-up history.');
    return;
  }
  $('payment-list').setAttribute('aria-busy', 'true');
  try {
    const { topups } = await accountApi('/v1/topups');
    if (request !== paymentsRequest || generation !== epoch) return;
    state.topups = topups;
    if (!topups.length) {
      note('payment-list', 'No top-ups yet.');
      return;
    }
    const entries = topups.map((record) => [
      time(record.createdAt), `${record.amountUsdc} USDC`, record.network, status(record.state),
      button('Details', () => showPayment(record), 'dash-row-action'),
    ]);
    $('payment-list').replaceChildren(table(['Created', 'Amount', 'Network', 'State', 'Details'], entries, 'Top-up history'));
  } catch (error) {
    if (request === paymentsRequest && generation === epoch) note('payment-list', error.message);
  } finally {
    if (request === paymentsRequest) $('payment-list').setAttribute('aria-busy', 'false');
  }
}

function showPayment(payment) {
  const previousState = state.payment?.state;
  clearCheckout();
  state.payment = payment;
  const expired = payment.state === 'expired' || (payment.state === 'pending' && Date.parse(payment.expiresAt) <= Date.now());
  const pending = payment.state === 'pending' && !expired;
  const funded = payment.state === 'funded';
  const hasPayLink = pending && /^solana:[1-9A-HJ-NP-Za-km-z]{32,44}\?/.test(payment.paymentUrl ?? '');
  const canAutoCheck = hasPayLink && Boolean(payment.reference);
  const devnet = payment.network === 'devnet';
  const network = devnet ? 'Solana devnet · Test USDC' : 'Solana mainnet';
  const details = [['Amount', `${payment.amountUsdc} USDC`], ['Network', network]];
  details.push(funded ? ['Credited at', time(payment.paidAt)] : ['Pay by', time(payment.expiresAt)]);
  if (payment.signature) {
    const cluster = devnet ? '?cluster=devnet' : '';
    details.push(['Transaction', link('View on Solana Explorer', `https://explorer.solana.com/tx/${encodeURIComponent(payment.signature)}${cluster}`)]);
  }
  $('payment-details').replaceChildren(...(hasPayLink ? [] : [detailList(details)]));

  const transfer = $('payment-transfer');
  transfer.replaceChildren();
  if (pending) {
    const fields = [
      ['Recipient wallet', payment.recipient, 'Copy recipient wallet'],
      ['USDC mint', payment.mint, 'Copy USDC mint'],
      ['Memo', payment.memo, 'Copy memo'],
    ];
    transfer.append(
      node('p', 'For a manual transfer, send the exact amount and include this memo in the same transaction.'),
      detailList(fields.map(([label, value, action]) => [label, paymentCopyField(value, action)])),
    );
  }
  $('solana-pay-checkout').hidden = !hasPayLink;
  $('check-expired-payment').hidden = !expired || !payment.reference;
  $('check-expired-payment').disabled = false;
  $('check-payment').hidden = !canAutoCheck;
  $('check-payment').disabled = false;
  $('payment-title').textContent = funded ? 'Payment receipt' : expired ? 'Top-up expired' : 'Add USDC credit';
  $('verify-payment').reset();
  $('payment-error').textContent = '';
  const recovery = $('payment-manual');
  recovery.hidden = funded;
  recovery.open = pending && !hasPayLink;
  recovery.querySelector('summary').textContent = pending ? 'Manual transfer and recovery' : 'Verify a transaction signature';
  if (funded) showPaymentStatus('Payment verified. Your credit is available.', 'complete');
  else if (expired) showPaymentStatus('Already paid before the deadline? Check the finalized transaction or enter its signature.', 'expired');
  else if (canAutoCheck) showPaymentStatus('Waiting for payment', 'pending');
  else showPaymentStatus('Verify the signature after your wallet confirms the transfer.', 'pending');

  const walletLink = $('pay-in-wallet');
  walletLink.hidden = devnet || !hasPayLink;
  if (walletLink.hidden) walletLink.removeAttribute('href');
  else walletLink.href = payment.paymentUrl;
  $('copy-payment-link').classList.toggle('button-dark', devnet);
  $('copy-payment-link').textContent = 'Copy payment link';
  if (hasPayLink) {
    $('payment-cluster').textContent = network;
    $('payment-cluster').dataset.network = devnet ? 'devnet' : 'mainnet';
    $('payment-amount').replaceChildren(node('span', payment.amountUsdc), ' ', node('span', 'USDC', 'payment-unit'));
    $('payment-scan-copy').textContent = devnet ? 'Switch your Solana Pay wallet to devnet before scanning.' : 'Scan the QR with a Solana Pay wallet.';
    $('payment-deadline').replaceChildren('Pay by ', time(payment.expiresAt));
  }

  const dialog = $('payment-dialog');
  if (!dialog.open) dialog.showModal();
  else if (payment.state !== previousState) $('payment-title').focus();
  if (canAutoCheck || (expired && payment.reference)) {
    checkout = { payment, controller: new AbortController(), account: state.customer.id, automatic: canAutoCheck };
  }
  if (canAutoCheck) {
    loadCheckoutQr(checkout);
    schedulePaymentCheck(checkout);
  } else if (hasPayLink) {
    $('payment-qr').setAttribute('aria-busy', 'false');
    note('payment-qr', 'Use the payment link in your wallet.');
  }
}

function showPaymentStatus(message, tone) {
  const status = $('payment-status');
  status.dataset.tone = tone;
  if ($('payment-message').textContent !== message) $('payment-message').textContent = message;
}

function paymentCopyField(value, label) {
  const field = node('span', null, 'payment-copy-field');
  const control = button('Copy', () => copyText(value, control, 'Copy'), 'payment-status-action');
  control.setAttribute('aria-label', label);
  field.append(node('code', value), control);
  return field;
}

function clearCheckout() {
  if (checkout) {
    checkout.controller.abort();
    clearTimeout(checkout.timer);
    if (checkout.imageUrl) URL.revokeObjectURL(checkout.imageUrl);
    checkout = undefined;
  }
  $('payment-qr').setAttribute('aria-busy', 'false');
  $('payment-qr').replaceChildren();
}

async function loadCheckoutQr(current) {
  $('payment-qr').setAttribute('aria-busy', 'true');
  note('payment-qr', 'Creating QR code…');
  try {
    const response = await fetch(`/v1/topups/${encodeURIComponent(current.payment.id)}/qr`, {
      headers: { 'X-TracePier-Client': 'dashboard', 'X-TracePier-Account': current.account },
      redirect: 'error',
      signal: current.controller.signal,
    });
    if (!response.ok || response.headers.get('content-type') !== 'image/png') throw new Error('QR unavailable.');
    const png = await response.blob();
    if (checkout !== current) return;
    const image = node('img');
    image.alt = 'Scan the Solana Pay USDC payment request';
    image.width = 192;
    image.height = 192;
    current.imageUrl = URL.createObjectURL(png);
    image.src = current.imageUrl;
    $('payment-qr').replaceChildren(image);
  } catch {
    if (checkout === current) note('payment-qr', 'QR unavailable. Use the payment link.');
  } finally {
    if (checkout === current) $('payment-qr').setAttribute('aria-busy', 'false');
  }
}

function schedulePaymentCheck(current, delay = 10) {
  clearTimeout(current.timer);
  if (checkout === current && current.automatic && !document.hidden) {
    current.timer = setTimeout(() => checkPayment(current), Math.max(delay, 8) * 1_000);
  }
}

async function checkPayment(current) {
  if (!current || checkout !== current || current.checking || document.hidden) return;
  clearTimeout(current.timer);
  current.checking = true;
  const button = $(current.automatic ? 'check-payment' : 'check-expired-payment');
  button.disabled = true;
  let retry = 10;
  try {
    const result = await accountApi(`/v1/topups/${encodeURIComponent(current.payment.id)}/check`, {
      method: 'POST', signal: current.controller.signal,
    });
    if (checkout !== current) return;
    if (result.topup.state === 'funded') {
      showPayment(result.topup);
      await Promise.all([loadPayments(), loadOverview()]);
    } else if (result.topup.state === 'expired' && current.automatic) {
      showPayment(result.topup);
      await loadPayments();
    } else if (result.topup.state === 'expired') {
      showPaymentStatus('No finalized transaction found. If you already paid, verify with the transaction signature.', 'expired');
    } else {
      showPaymentStatus('Waiting for payment', 'pending');
      retry = result.retryAfterSeconds ?? retry;
    }
  } catch (error) {
    if (checkout === current) showPaymentStatus(error.message, 'error');
    retry = 20;
  } finally {
    current.checking = false;
    if (checkout === current) {
      button.disabled = false;
      schedulePaymentCheck(current, retry);
    }
  }
}

async function copyText(text, control, label) {
  try {
    await navigator.clipboard.writeText(text);
    control.textContent = 'Copied';
  } catch {
    control.textContent = 'Copy unavailable';
  }
  setTimeout(() => { control.textContent = label; }, 1600);
}

function amountInMicros(value) {
  const text = value.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  const units = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
  return Number.isSafeInteger(units) ? units : null;
}

function withSubmit(form, errorId, fn, { access = false } = {}) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    if (submit.disabled || (access && accessPending)) return;
    if (access) accessPending = true;
    const generation = epoch;
    const message = $(errorId);
    message.textContent = '';
    submit.disabled = true;
    form.setAttribute('aria-busy', 'true');
    try {
      await fn();
    } catch (error) {
      if (generation === epoch) {
        message.classList.add('dash-message');
        message.textContent = error.message;
      }
    } finally {
      if (access) accessPending = false;
      submit.disabled = false;
      form.setAttribute('aria-busy', 'false');
    }
  });
}

withSubmit($('privy-email-form'), 'access-message', async () => {
  const email = $('privy-email').value.trim();
  const client = await loadPrivyClient();
  await client.sendCode(email);
  privyEmail = email;
  $('privy-code-help').textContent = `Enter the code sent to ${email}.`;
  showPrivyForm('code', { focus: true });
}, { access: true });

withSubmit($('privy-code-form'), 'access-message', async () => {
  if (!privyEmail) throw new Error('Request a new verification code.');
  const code = $('privy-code').value;
  $('privy-code').value = '';
  const client = await loadPrivyClient();
  await exchangePrivyToken(client, await client.signIn(privyEmail, code));
}, { access: true });

withSubmit($('privy-link-form'), 'access-message', async () => {
  const legacyPassword = $('privy-legacy-password').value;
  $('privy-legacy-password').value = '';
  if (!privyAccessToken) throw new Error('Request a new verification code.');
  await completePrivySignIn({ accessToken: privyAccessToken, legacyPassword });
}, { access: true });

$('privy-use-email').addEventListener('click', () => {
  if (!accessPending) showPrivyForm('email', { focus: true });
});
$('privy-cancel-link').addEventListener('click', () => {
  if (accessPending) return;
  privyClient?.then((client) => client.signOut()).catch(() => {});
  showPrivyForm('email', { focus: true });
});

async function runSignInAction(control, action) {
  if (accessPending) return;
  accessPending = true;
  control.disabled = true;
  $('access-message').textContent = '';
  try {
    await action();
  } catch (error) {
    $('access-message').textContent = error.message;
  } finally {
    accessPending = false;
    control.disabled = false;
  }
}

for (const control of document.querySelectorAll('[data-oauth-provider]')) {
  control.addEventListener('click', () => runSignInAction(control, async () => {
    const client = await loadPrivyClient();
    await client.startOAuth(control.dataset.oauthProvider, accessTool);
  }));
}

$('privy-use-wallet').addEventListener('click', (event) => runSignInAction(event.currentTarget, async () => {
  const { walletChoices } = await import('/privy-sign-in.js');
  const options = walletChoices();
  $('privy-wallet-help').textContent = options.length
    ? 'Approve the sign-in message in your Ethereum wallet.'
    : 'Open TracePier in an Ethereum wallet browser or enable a browser wallet, then try again.';
  const choices = options.map((wallet) => {
    let choice;
    choice = button(wallet.name, () => runSignInAction(choice, async () => {
      const client = await loadPrivyClient();
      let accessToken;
      try {
        accessToken = await client.signInWithWallet(wallet);
      } catch {
        throw new Error('Wallet sign-in did not complete. Unlock your wallet and try again.');
      }
      await exchangePrivyToken(client, accessToken);
    }), 'button');
    return choice;
  });
  $('privy-wallets').replaceChildren(...choices);
  showPrivyForm('wallet', { focus: true });
}));

$('privy-cancel-wallet').addEventListener('click', () => {
  if (accessPending) return;
  showPrivyForm('email');
  $('privy-use-wallet').focus();
});

function takeOAuthCallback() {
  if (location.pathname !== '/login') return;
  const url = new URL(location.href);
  const entries = [...url.searchParams.keys()].filter((key) => key.startsWith('privy_oauth_'));
  if (!entries.length) return;
  const parameters = {
    code: url.searchParams.get('privy_oauth_code'),
    state: url.searchParams.get('privy_oauth_state'),
    error: entries.some((key) => key.startsWith('privy_oauth_error')),
  };
  for (const key of entries) url.searchParams.delete(key);
  history.replaceState(null, '', url);
  return parameters;
}

withSubmit($('key-form'), 'key-form-error', async () => {
  const generation = epoch;
  const name = $('key-name').value.trim();
  const expiresInDays = Number($('key-expiry').value) || undefined;
  if (!name) throw new Error('Enter a label for the key.');
  const kind = document.querySelector('input[name="key-kind"]:checked')?.value ?? 'secret';
  const body = { name, expiresInDays, kind };
  if (kind === 'agent' && !v1()) {
    for (const [field, input] of [['dailyActionLimitMicros', 'key-daily'], ['approvalAboveMicros', 'key-approval']]) {
      const text = $(input).value.trim();
      if (!text) continue;
      const micros = amountInMicros(text);
      if (micros === null) throw new Error('Enter each limit as a dollar amount with up to six decimal places.');
      body[field] = micros;
    }
  }
  const { key } = await accountApi('/v1/customer/keys', { method: 'POST', body });
  if (generation !== epoch || !$('key-dialog').open) {
    if (generation === epoch) loadKeys();
    return;
  }
  $('key-form').hidden = true;
  $('key-form').reset();
  $('key-dialog-title').textContent = 'API key created';
  $('issued-value').value = key.token;
  $('issued-key').hidden = false;
  $('issued-title').focus();
  loadKeys();
});

withSubmit($('revoke-form'), 'revoke-error', async () => {
  const generation = epoch;
  const id = state.pendingRevoke;
  if (!id) return;
  await accountApi(`/v1/customer/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (generation !== epoch) return;
  if (state.pendingRevoke === id && $('revoke-dialog').open) $('revoke-dialog').close();
  await loadKeys();
  if (state.view === 'keys') $('create-key-button').focus();
});

withSubmit($('budget-form'), 'budget-error', async () => {
  const generation = epoch;
  const dailyLimitMicros = $('daily-enabled').checked ? amountInMicros($('daily-limit').value) : null;
  const perCallLimitMicros = $('per-call-enabled').checked ? amountInMicros($('per-call-limit').value) : null;
  $('budget-status').textContent = '';
  if (($('daily-enabled').checked && dailyLimitMicros === null) || ($('per-call-enabled').checked && perCallLimitMicros === null)) {
    throw new Error('Enter each enabled limit as a dollar amount with up to six decimal places.');
  }
  const data = await accountApi('/v1/customer/budgets', { method: 'PUT', body: { dailyLimitMicros, perCallLimitMicros } });
  if (generation !== epoch) return;
  budgetRequest++;
  $('budget-form').setAttribute('aria-busy', 'false');
  state.budgets = data;
  renderBudgetForm();
  $('budget-status').textContent = 'Budgets saved.';
});

withSubmit($('topup-form'), 'billing-message', async () => {
  const generation = epoch;
  const funding = state.health.customerAccess.topups;
  const amountMicros = amountInMicros($('topup-amount').value);
  if (!funding || amountMicros === null || amountMicros < funding.minMicros || amountMicros > funding.maxMicros) {
    throw new Error('Enter an amount within the top-up limits, using up to six decimal places.');
  }
  const { topup } = await accountApi('/v1/topups', { method: 'POST', body: { amountMicros } });
  if (generation !== epoch) return;
  $('topup-form').reset();
  showPayment(topup);
  loadPayments();
});

withSubmit($('verify-payment'), 'payment-error', async () => {
  const generation = epoch;
  const paymentId = state.payment?.id;
  const signature = $('payment-signature').value.trim();
  if (!paymentId || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) throw new Error('Enter a valid Solana transaction signature.');
  const { topup } = await accountApi(`/v1/topups/${encodeURIComponent(paymentId)}/confirm`, { method: 'POST', body: { signature } });
  if (generation !== epoch) return;
  if ($('payment-dialog').open && state.payment?.id === paymentId) {
    showPayment(topup);
  }
  await Promise.all([loadPayments(), loadOverview()]);
});

for (const choice of document.querySelectorAll('input[name="key-kind"]')) {
  choice.addEventListener('change', () => { $('agent-limits').hidden = v1() || document.querySelector('input[name="key-kind"]:checked')?.value !== 'agent'; });
}
withSubmit($('kill-form'), 'kill-error', () => agents.togglePause());
for (const choice of document.querySelectorAll('input[name="oauth-kind"]')) {
  choice.addEventListener('change', () => { $('oauth-limits').hidden = v1() || document.querySelector('input[name="oauth-kind"]:checked')?.value !== 'agent'; });
}
withSubmit($('oauth-form'), 'oauth-error', async () => {
  const kind = document.querySelector('input[name="oauth-kind"]:checked')?.value ?? 'agent';
  const body = { decision: 'approve', kind };
  if (kind === 'agent' && !v1()) {
    for (const [field, input] of [['dailyActionLimitMicros', 'oauth-daily'], ['approvalAboveMicros', 'oauth-approval']]) {
      const text = $(input).value.trim();
      if (!text) continue;
      const micros = amountInMicros(text);
      if (micros === null) throw new Error('Enter each limit as a dollar amount with up to six decimal places.');
      body[field] = micros;
    }
  }
  await decideOAuth(body);
});
$('oauth-deny').addEventListener('click', async () => {
  try {
    await decideOAuth({ decision: 'deny' });
  } catch (error) {
    $('oauth-error').textContent = error.message;
  }
});
withSubmit($('webhook-form'), 'webhook-error', () => agents.createWebhook());
withSubmit($('provider-key-form'), 'provider-key-error', () => agents.saveProviderKey());

$('create-key-button').addEventListener('click', () => {
  resetKeyDialog();
  $('key-dialog').showModal();
  $('key-name').focus();
});
$('issued-copy').addEventListener('click', () => copyText($('issued-value').value, $('issued-copy'), 'Copy key'));
$('issued-dismiss').addEventListener('click', () => $('key-dialog').close());
$('key-dialog').addEventListener('close', resetKeyDialog);
$('cancel-revoke').addEventListener('click', () => $('revoke-dialog').close());
$('revoke-dialog').addEventListener('close', () => {
  state.pendingRevoke = undefined;
  $('revoke-copy').textContent = '';
  $('revoke-error').textContent = '';
});
for (const control of document.querySelectorAll('[data-key-filter]')) {
  control.addEventListener('click', () => {
    state.keyFilter = control.dataset.keyFilter;
    for (const item of document.querySelectorAll('[data-key-filter]')) item.setAttribute('aria-pressed', String(item === control));
    renderKeys();
  });
}
for (const [checkbox, input] of [['daily-enabled', 'daily-limit'], ['per-call-enabled', 'per-call-limit']]) {
  $(checkbox).addEventListener('change', () => {
    $(input).disabled = !$(checkbox).checked;
    $(input).required = $(checkbox).checked;
    $('budget-status').textContent = '';
  });
}
$('workspace-search').addEventListener('input', renderCatalog);
const runFilters = [...document.querySelectorAll('[data-run-filter]')];
for (const control of runFilters) control.addEventListener('click', () => {
  state.runFilter = control.dataset.runFilter;
  for (const option of runFilters) option.setAttribute('aria-pressed', String(option === control));
  renderRunHistory();
});
$('refresh-history').addEventListener('click', loadRuns);
$('signout-button').addEventListener('click', async () => {
  const control = $('signout-button');
  control.disabled = true;
  try {
    await accountApi('/v1/customer/session', { method: 'DELETE' });
    privyClient?.then((client) => client.signOut()).catch(() => {});
    endSession();
    $('privy-email').focus();
  } catch (error) {
    $('account-message').textContent = error.message;
  } finally {
    control.disabled = false;
  }
});
$('refresh-dashboard').addEventListener('click', async () => {
  $('refresh-dashboard').disabled = true;
  $('account-message').textContent = '';
  try { await refreshView(true); }
  finally { $('refresh-dashboard').disabled = false; }
});
$('usage-days').addEventListener('change', () => {
  state.days = Number($('usage-days').value);
  loadOverview();
});
for (const control of document.querySelectorAll('[data-metric]')) {
  control.addEventListener('click', () => {
    state.metric = control.dataset.metric;
    for (const item of document.querySelectorAll('[data-metric]')) item.setAttribute('aria-pressed', String(item === control));
    renderChart();
  });
}
$('payment-dialog').addEventListener('close', () => {
  if ($('payment-dialog').open) return;
  clearCheckout();
  state.payment = undefined;
  $('verify-payment').reset();
  $('payment-details').replaceChildren();
  $('payment-transfer').replaceChildren();
  $('payment-error').textContent = '';
  $('payment-message').textContent = '';
});
$('check-payment').addEventListener('click', () => checkPayment(checkout));
$('check-expired-payment').addEventListener('click', () => checkPayment(checkout));
$('copy-payment-link').addEventListener('click', () => {
  if (state.payment?.paymentUrl) copyText(state.payment.paymentUrl, $('copy-payment-link'), 'Copy payment link');
});
document.addEventListener('visibilitychange', () => {
  if (checkout) schedulePaymentCheck(checkout);
});
$('receipt-dialog').addEventListener('close', () => {
  if ($('receipt-dialog').open) return;
  receiptRequest += 1;
  closeReceiptCard?.();
  closeReceiptCard = undefined;
  $('receipt-content').replaceChildren();
  if (location.hash.startsWith('#usage/')) history.replaceState(null, '', '#usage');
});
window.addEventListener('hashchange', () => showView({ focus: true }));
window.addEventListener('pagehide', () => {
  for (const id of ['issued-value', 'privy-code', 'privy-legacy-password']) $(id).value = '';
  privyAccessToken = undefined;
  if ($('key-dialog').open) $('key-dialog').close();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    if (state.customer) endSession({ recheck: true });
    initialize();
  }
});
$('skip-dashboard').addEventListener('click', (event) => {
  event.preventDefault();
  $(state.customer ? 'view-title' : 'dashboard-main').focus();
});

async function initialize() {
  const callback = takeOAuthCallback();
  showAccess('loading');
  try {
    state.health = await api('/health');
    if (state.health.mode === 'local') {
      showAccess('local');
      return;
    }
    const { customerAccess } = state.health;
    const signupCredit = customerAccess?.signupCreditMicros;
    $('access-description').textContent = freeRuns() ? 'All Playbooks are free during the beta. No deposit required.' : signupCredit > 0
      ? `New accounts get ${money(signupCredit)} in credit for skill runs.`
      : 'Create an account or pick up where you left off.';
    if (!privySettings()) {
      showAccess('unavailable', 'Account sign-in unavailable', 'This gateway has not configured Privy sign-in.');
      return;
    }
    if (!customerAccess.sessions) {
      showAccess('unavailable', 'Dashboard unavailable', 'Connect from the configured TracePier site to sign in.');
      return;
    }
    const { customer } = await api('/v1/customer/session');
    if (customer?.authProvider === 'privy') {
      if (accessTool) openAccessTool();
      else showAccount(customer);
    } else {
      let callbackError;
      if (callback) {
        try {
          const client = await loadPrivyClient();
          const { token, tool } = await client.finishOAuth(callback);
          accessTool = catalogTool(tool) ?? accessTool;
          await exchangePrivyToken(client, token);
          return;
        } catch (error) {
          callbackError = error.message;
        }
      }
      showAccess('form');
      showPrivyForm('email');
      if (callbackError) $('access-message').textContent = callbackError;
    }
  } catch (error) {
    showAccess('unavailable', 'Dashboard unavailable', error.message);
  }
}
$('retry-availability').addEventListener('click', initialize);
mountAgentSetup($('agent-setup'));
document.querySelector('.dash-search-icon').append(toolCatalogIcon('search'));
initialize();
