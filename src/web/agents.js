// Dashboard: the "Needs attention" panel and setup checklist, the Approvals inbox for agent actions,
// and the Controls view (your CoinGecko key, kill switch, webhooks, audit log).

const $ = (id) => document.getElementById(id);
const when = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ACTION_STATES = { cleared: ['Allowed', 'complete'], pending: ['Waiting', 'neutral'], approved: ['Approved', 'complete'], denied: ['Denied by a person', 'failed'], expired: ['Expired', 'neutral'], refused: ['Denied by Guard', 'failed'] };
const DEFAULT_EVENTS = ['approval.requested', 'approval.decided', 'guard.denied', 'balance.low'];

function node(tag, text, className) {
  const output = document.createElement(tag);
  if (text != null) output.textContent = text;
  if (className) output.className = className;
  return output;
}

function button(text, handler, className = 'dash-row-action') {
  const output = node('button', text, className);
  output.type = 'button';
  output.addEventListener('click', handler);
  return output;
}

function stamp(value) {
  if (!value) return node('span', '—');
  const date = new Date(value);
  const output = node('time', when.format(date));
  output.dateTime = date.toISOString();
  return output;
}

function money(micros) {
  return Number.isFinite(micros) ? usd.format(micros / 1_000_000) : '—';
}

function badge(label, tone) {
  return node('span', label, `dash-state is-${tone}`);
}

function table(headers, rows, label) {
  const wrap = node('div', null, 'dash-table-wrap');
  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', label);
  const element = node('table', null, 'dash-table');
  const head = element.createTHead().insertRow();
  for (const title of headers) {
    const cell = node('th', title);
    cell.scope = 'col';
    head.append(cell);
  }
  const body = element.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    for (const value of row) line.insertCell().append(value ?? '—');
  }
  wrap.append(element);
  return wrap;
}

function empty(target, message) {
  $(target).replaceChildren(node('p', message, 'dash-empty'));
}

export function createAgentsView({ accountApi, copyText, getEpoch, onChange = () => {}, isHidden = () => false }) {
  const state = { events: null };

  // ---- Needs attention and setup ----
  function renderAttention(data) {
    // Leave out items and setup steps for features this dashboard hides (V1 and free runs).
    const items = data.items.filter((item) => !isHidden(item));
    $('attention-panel').hidden = !items.length;
    const { health } = data;
    $('attention-health').textContent = health.runs
      ? `${health.runs} runs in 24 h · ${health.errorRatePct}% failed${health.medianRunMs != null ? ` · median ${health.medianRunMs} ms` : ''}`
      : '';
    $('attention-items').replaceChildren(...items.map((item) => {
      const row = node('li', null, `dash-attention-item is-${item.severity}`);
      const text = node('div');
      text.append(node('strong', item.title));
      if (item.detail) text.append(node('small', item.detail));
      const go = node('a', item.action, 'button');
      go.href = `#${item.target}`;
      row.append(text, go);
      return row;
    }));
    const steps = data.setup.steps.filter((step) => !isHidden(step));
    const setup = { steps, done: steps.filter(({ done }) => done).length, total: steps.length };
    $('setup-panel').hidden = setup.done === setup.total;
    $('setup-progress').textContent = `${setup.done} of ${setup.total} done`;
    $('setup-meter').max = setup.total;
    $('setup-meter').value = setup.done;
    $('setup-steps').replaceChildren(...setup.steps.map((step) => {
      const row = node('li', null, step.done ? 'is-done' : '');
      const label = node('a', step.title);
      label.href = `#${step.target}`;
      row.append(node('span', step.done ? 'Done' : 'To do', 'visually-hidden'), label);
      return row;
    }));
    const pending = items.find(({ id }) => id === 'approvals')?.count ?? 0;
    $('approvals-badge').hidden = !pending;
    $('approvals-badge').textContent = pending ? String(pending) : '';
    $('approvals-badge').setAttribute('aria-label', `${pending} waiting`);
  }

  async function loadAttention() {
    const generation = getEpoch();
    try {
      const data = await accountApi('/v1/customer/attention');
      if (generation === getEpoch()) renderAttention(data);
    } catch {
      // The checklist is a convenience. The rest of the dashboard works without it.
    }
  }

  // ---- Approvals ----
  function approvalCard(approval) {
    const card = node('article', null, 'dash-approval');
    const { summary } = approval;
    const title = node('h3', `${approval.requester.label ?? 'An API key'} wants to ${summary.action ?? 'act'}${summary.valueUsd != null ? ` ${usd.format(summary.valueUsd)}` : ''}`);
    const meta = node('p', null, 'dash-muted');
    meta.append(approval.mode === 'test' ? 'Test key · ' : '', 'Asked ', stamp(approval.createdAt), ' · expires ', stamp(approval.expiresAt));
    const reasons = node('ul', null, 'dash-approval-reasons');
    for (const reason of summary.reasons ?? []) reasons.append(node('li', reason));
    for (const signal of summary.signals ?? []) reasons.append(node('li', `${signal.severity}: ${signal.title}`));
    const subject = summary.description ? node('p', summary.description, 'dash-approval-subject') : null;
    const note = node('input');
    note.type = 'text';
    note.maxLength = 500;
    note.placeholder = 'Note (optional)';
    note.setAttribute('aria-label', 'Note for this decision');
    const decide = async (decision, control) => {
      const generation = getEpoch();
      $('approval-error').textContent = '';
      for (const action of card.querySelectorAll('button')) action.disabled = true;
      try {
        await accountApi(`/v1/approvals/${encodeURIComponent(approval.id)}/${decision}`, { method: 'POST', body: { ...(note.value.trim() && { note: note.value.trim() }) } });
        if (generation !== getEpoch()) return;
        await Promise.all([loadApprovals(), loadAttention()]);
        onChange();
      } catch (error) {
        if (generation === getEpoch()) $('approval-error').textContent = error.message;
        for (const action of card.querySelectorAll('button')) action.disabled = false;
        control.focus();
      }
    };
    const actions = node('div', null, 'dash-action-row');
    const approve = button('Approve', () => decide('approve', approve), 'button button-dark');
    const deny = button('Deny', () => decide('deny', deny), 'button');
    actions.append(note, approve, deny);
    card.append(title, meta, ...(subject ? [subject] : []), reasons, actions);
    return card;
  }

  async function loadApprovals() {
    const generation = getEpoch();
    try {
      const [{ approvals }, { actions }] = await Promise.all([
        accountApi('/v1/approvals?limit=50'),
        accountApi('/v1/customer/agent-actions?limit=30'),
      ]);
      if (generation !== getEpoch()) return;
      const pending = approvals.filter(({ status }) => status === 'pending');
      $('pending-count').textContent = pending.length ? `${pending.length} waiting` : '';
      if (pending.length) $('approval-pending').replaceChildren(...pending.map(approvalCard));
      else empty('approval-pending', 'Nothing is waiting. When Guard sends an agent action to review, it appears here.');

      const decided = approvals.filter(({ status }) => status !== 'pending');
      if (!decided.length) empty('approval-history', 'Decisions will appear here.');
      else $('approval-history').replaceChildren(table(['Request', 'Value', 'Outcome', 'By', 'When', 'Signed approval'], decided.map((approval) => [
        `${approval.requester.label ?? 'API key'}: ${approval.summary.description ?? approval.summary.action ?? 'action'}`,
        money(approval.valueMicros),
        badge(approval.status[0].toUpperCase() + approval.status.slice(1), approval.status === 'approved' ? 'complete' : approval.status === 'denied' ? 'failed' : 'neutral'),
        approval.decidedBy ?? '—',
        stamp(approval.decidedAt),
        approval.attestation ? button('Copy', (event) => copyText(JSON.stringify({ attestation: approval.attestation }, null, 2), event.currentTarget, 'Copy')) : '—',
      ]), 'Decided approvals'));

      if (!actions.length) empty('agent-actions', 'Create an agent key, then call Guard with it. Its actions appear here.');
      else $('agent-actions').replaceChildren(table(['Key', 'Action', 'Value', 'Outcome', 'When'], actions.map((action) => {
        const [label, tone] = ACTION_STATES[action.status] ?? [action.status, 'neutral'];
        return [action.keyLabel ?? 'Standalone key', action.action ?? '—', money(action.valueMicros), badge(label, tone), stamp(action.createdAt)];
      }), 'Agent activity'));
    } catch (error) {
      if (generation === getEpoch()) empty('approval-pending', error.message);
    }
  }

  // ---- Controls: your CoinGecko key ----
  function renderProviderKey({ keys, managed }) {
    const key = keys.find(({ provider }) => provider === 'coingecko') ?? null;
    state.providerKey = key;
    const plan = key && (key.planName ?? (key.plan === 'demo' ? 'Demo' : 'Paid'));
    $('provider-key-state').replaceChildren(!key ? badge(managed.coingecko ? 'Using NodeX access' : 'No key', 'neutral')
      : key.usable ? badge(`${plan} · ${key.maskedKey}`, 'complete') : badge('Add the key again', 'failed'));
    $('provider-key-copy').textContent = key
      ? `Saved ${when.format(new Date(key.updatedAt))}. Live runs that read CoinGecko use this key, and your CoinGecko plan limits apply.`
      : managed.coingecko
        ? 'Live runs use NodeX’s CoinGecko access, so you do not need a key. Add one only to use your own CoinGecko plan instead.'
        : 'Add your CoinGecko API key to run CoinGecko skills live. Test keys run them free on recorded data.';
    $('provider-key-label').textContent = key ? 'Replace the key' : 'CoinGecko API key';
    $('provider-key-submit').textContent = key ? 'Replace key' : 'Save key';
    $('provider-key-remove').hidden = !key;
  }

  async function loadProviderKey() {
    const generation = getEpoch();
    try {
      const data = await accountApi('/v1/customer/provider-keys');
      if (generation !== getEpoch()) return;
      $('provider-key-card').hidden = false;
      renderProviderKey(data);
    } catch (error) {
      if (generation !== getEpoch()) return;
      // Servers without workspace keys do not have the route. Hide the card there.
      if (error.status === 404) $('provider-key-card').hidden = true;
      else $('provider-key-error').textContent = error.message;
    }
  }

  async function saveProviderKey() {
    const input = $('provider-key-input');
    const apiKey = input.value.trim();
    if (!apiKey) throw new Error('Paste your CoinGecko API key.');
    await accountApi('/v1/customer/provider-keys/coingecko', { method: 'PUT', body: { apiKey } });
    input.value = '';
    await Promise.all([loadProviderKey(), loadAudit()]);
  }

  async function removeProviderKey() {
    if (!state.providerKey || !window.confirm('Remove your CoinGecko key? Live runs that read CoinGecko stop until you add one again.')) return;
    const control = $('provider-key-remove');
    control.disabled = true;
    $('provider-key-error').textContent = '';
    try {
      await accountApi('/v1/customer/provider-keys/coingecko', { method: 'DELETE' });
      await Promise.all([loadProviderKey(), loadAudit()]);
    } catch (error) {
      $('provider-key-error').textContent = error.message;
    } finally {
      control.disabled = false;
    }
  }

  // ---- Controls: kill switch ----
  function renderPause(workspace) {
    state.paused = workspace.paused;
    $('kill-card').classList.toggle('is-paused', workspace.paused);
    $('kill-state').replaceChildren(workspace.paused ? badge('All keys paused', 'failed') : badge('Keys active', 'complete'));
    $('kill-copy').textContent = workspace.paused
      ? `Paused ${when.format(new Date(workspace.pausedAt))}${workspace.pausedBy ? ` by ${workspace.pausedBy}` : ''}${workspace.reason ? `: ${workspace.reason}` : ''}. API keys get WORKSPACE_PAUSED until you resume.`
      : 'Pause every API key in this workspace at once. Dashboard access stays on.';
    $('kill-reason').hidden = workspace.paused;
    $('kill-reason-label').hidden = workspace.paused;
    $('kill-submit').textContent = workspace.paused ? 'Resume all keys' : 'Pause all keys';
    $('kill-submit').className = workspace.paused ? 'button button-dark' : 'button button-danger';
  }

  async function togglePause() {
    const path = state.paused ? '/v1/customer/workspace/resume' : '/v1/customer/workspace/pause';
    const reason = $('kill-reason').value.trim();
    const { workspace } = await accountApi(path, { method: 'POST', body: state.paused || !reason ? {} : { reason } });
    $('kill-reason').value = '';
    renderPause(workspace);
    loadAudit();
    loadAttention();
  }

  // ---- Controls: webhooks ----
  function renderEventPicker() {
    if (!state.events || $('webhook-events').childElementCount) return;
    $('webhook-events').replaceChildren(...state.events.filter(({ type }) => type !== 'test.ping').map(({ type, description }) => {
      const label = node('label', null, 'dash-switch');
      const box = node('input');
      box.type = 'checkbox';
      box.value = type;
      box.checked = DEFAULT_EVENTS.includes(type);
      const text = node('span');
      text.append(node('code', type), ` ${description}`);
      label.append(box, text);
      return label;
    }));
  }

  async function webhookAction(endpoint, path, method = 'POST', control) {
    const generation = getEpoch();
    $('webhook-error').textContent = '';
    if (control) control.disabled = true;
    try {
      const output = await accountApi(`/v1/webhooks/${encodeURIComponent(endpoint.id)}${path}`, { method, ...(method === 'POST' && { body: {} }) });
      if (generation !== getEpoch()) return;
      if (output?.secret) showSecret(output.secret, 'Save the new signing secret now. The old one keeps working for 24 hours.');
      await Promise.all([loadWebhooks(), loadAudit()]);
    } catch (error) {
      if (generation === getEpoch()) $('webhook-error').textContent = error.message;
      if (control) control.disabled = false;
    }
  }

  function showSecret(secret, title) {
    $('webhook-secret-title').textContent = title;
    $('webhook-secret-value').value = secret;
    $('webhook-secret').hidden = false;
    $('webhook-secret-title').focus();
  }

  async function loadWebhooks() {
    const generation = getEpoch();
    try {
      if (!state.events) state.events = (await accountApi('/v1/webhooks/events')).events;
      const { endpoints } = await accountApi('/v1/webhooks');
      if (generation !== getEpoch()) return;
      renderEventPicker();
      $('webhook-count').textContent = endpoints.length ? `${endpoints.length} of 5` : '';
      if (!endpoints.length) {
        empty('webhook-list', 'No endpoints yet. Add one to get approval requests and denials in Slack, your server, or an agent.');
        return;
      }
      $('webhook-list').replaceChildren(table(['Endpoint', 'Status', 'Last delivery', 'Actions'], endpoints.map((endpoint) => {
        const actions = node('div', null, 'dash-row-actions');
        const send = button('Send test', (event) => webhookAction(endpoint, '/test', 'POST', event.currentTarget));
        const toggle = button(endpoint.status === 'enabled' ? 'Disable' : 'Enable', (event) => webhookAction(endpoint, endpoint.status === 'enabled' ? '/disable' : '/enable', 'POST', event.currentTarget));
        const rotate = button('Rotate secret', (event) => webhookAction(endpoint, '/rotate', 'POST', event.currentTarget));
        const remove = button('Delete', (event) => {
          if (window.confirm(`Delete the endpoint ${endpoint.url}? Pending deliveries to it are dropped.`)) webhookAction(endpoint, '', 'DELETE', event.currentTarget);
        }, 'dash-row-action dash-revoke');
        actions.append(send, toggle, rotate, remove);
        const failing = endpoint.consecutiveFailures > 0;
        const health = endpoint.status !== 'enabled' ? badge(endpoint.disabledReason === 'REPEATED_FAILURES' ? 'Disabled after failures' : 'Disabled', 'neutral')
          : failing ? badge(`Failing (${endpoint.consecutiveFailures})`, 'failed') : badge('Enabled', 'complete');
        const target = node('div', null, 'dash-webhook-target');
        target.append(node('code', endpoint.url), node('small', endpoint.events.join(' · ')));
        const last = [endpoint.lastSuccessAt, endpoint.lastFailureAt].filter(Boolean).sort().at(-1);
        return [target, health, stamp(last), actions];
      }), 'Webhook endpoints'));
    } catch (error) {
      if (generation === getEpoch()) empty('webhook-list', error.message);
    }
  }

  async function createWebhook() {
    const events = [...$('webhook-events').querySelectorAll('input:checked')].map(({ value }) => value);
    if (!events.length) throw new Error('Choose at least one event.');
    const { secret } = await accountApi('/v1/webhooks', { method: 'POST', body: { url: $('webhook-url').value.trim(), events } });
    $('webhook-url').value = '';
    showSecret(secret, 'Save this signing secret now. You can view it only once.');
    await Promise.all([loadWebhooks(), loadAudit(), loadAttention()]);
  }

  // ---- Controls: audit log ----
  async function loadAudit() {
    const generation = getEpoch();
    try {
      const { events } = await accountApi('/v1/customer/audit?limit=50');
      if (generation !== getEpoch()) return;
      if (!events.length) empty('audit-list', 'Changes to keys, your CoinGecko key, policies, webhooks, approvals, and the kill switch appear here.');
      else $('audit-list').replaceChildren(table(['When', 'Who', 'What', 'Target'], events.map((event) => [
        stamp(event.at), event.actor, node('code', event.action), event.target ?? '—',
      ]), 'Audit log'));
    } catch (error) {
      if (generation === getEpoch()) empty('audit-list', error.message);
    }
  }

  async function loadControls() {
    const generation = getEpoch();
    try {
      const { workspace } = await accountApi('/v1/customer/workspace');
      if (generation === getEpoch()) renderPause(workspace);
    } catch (error) {
      if (generation === getEpoch()) $('kill-error').textContent = error.message;
    }
    await Promise.all([loadProviderKey(), loadWebhooks(), loadAudit()]);
  }

  $('provider-key-remove').addEventListener('click', removeProviderKey);
  $('webhook-secret-copy').addEventListener('click', () => copyText($('webhook-secret-value').value, $('webhook-secret-copy'), 'Copy secret'));
  $('webhook-secret-dismiss').addEventListener('click', () => {
    $('webhook-secret').hidden = true;
    $('webhook-secret-value').value = '';
  });

  return { loadAttention, loadApprovals, loadControls, togglePause, createWebhook, saveProviderKey };
}
