// Dashboard Guardrails view: workspace policy, Playbook watches, receipt verification, and the
// signature, verdict, policy, and "what changed" sections of a run receipt.

const $ = (id) => document.getElementById(id);
const when = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });

const CONDITION_LABELS = {
  riskLevelAtLeast: (when) => ({ high: 'Risk level is high', elevated: 'Risk level is elevated or high', unknown: 'Risk level is not low' })[when.riskLevelAtLeast],
  signal: (when) => `${when.signal} is ${when.severityAtLeast} or worse`,
  status: () => 'Some sources failed',
  checkDisagrees: () => 'Sources disagree',
};
const RECOMMENDED_RULES = [
  { id: 'block-high-risk', action: 'block', when: { riskLevelAtLeast: 'high' } },
  { id: 'warn-partial-data', action: 'warn', when: { status: 'partial' } },
  { id: 'warn-sources-disagree', action: 'warn', when: { checkDisagrees: true } },
];
const INTERVALS = { 15: '15 minutes', 60: 'Hour', 360: '6 hours', 1440: 'Day', 10080: 'Week' };
const NOTIFY = { change: 'On change', material_change: 'On risk change', every: 'Every run' };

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

function summarizeArguments(args) {
  const text = Object.entries(args ?? {}).filter(([key]) => key !== 'format')
    .map(([key, value]) => `${key}: ${typeof value === 'string' && value.length > 14 ? `${value.slice(0, 6)}…${value.slice(-4)}` : JSON.stringify(value)}`).join(', ');
  return text || '—';
}

export function createGuardrails({ accountApi, api, copyText, getEpoch }) {
  const state = { policy: null, watches: null, playbooks: null, loading: null };

  function playbookName(id) {
    return state.playbooks?.find((tool) => tool.id === id)?.name ?? id;
  }

  async function loadPlaybooks() {
    if (state.playbooks) return state.playbooks;
    const { tools } = await api('/v1/tools?kind=playbook');
    state.playbooks = tools.filter((tool) => tool.pricing);
    const ruleSelect = $('rule-playbook');
    const watchSelect = $('watch-playbook');
    ruleSelect.replaceChildren(new Option('All Playbooks', ''));
    watchSelect.replaceChildren();
    for (const tool of state.playbooks) {
      ruleSelect.append(new Option(tool.name, tool.id));
      // Agent Guard checks one action before it happens; re-running it on a schedule has nothing to watch.
      if (tool.id !== 'pb.solana.guard') watchSelect.append(new Option(tool.name, tool.id));
    }
    fillWatchExample();
    return state.playbooks;
  }

  function priceOf(id) {
    const tool = state.playbooks?.find((entry) => entry.id === id);
    const micros = tool?.pricing?.maxCostMicros ?? null;
    return Number.isSafeInteger(micros) ? micros : null;
  }

  function fillWatchExample() {
    const tool = state.playbooks?.find((entry) => entry.id === $('watch-playbook').value);
    const example = tool?.examples?.[0];
    $('watch-arguments').value = example ? JSON.stringify(example, null, 2) : '{}';
    renderWatchCost();
  }

  function renderWatchCost() {
    const price = priceOf($('watch-playbook').value);
    const minutes = Number($('watch-interval').value);
    $('watch-cost').textContent = price === null ? '' : `${usd.format(price / 1e6)} per run · about ${usd.format((price / 1e6) * Math.round((30 * 24 * 60) / minutes))} a month at this interval.`;
  }

  function renderPolicy() {
    const policy = state.policy;
    if (!policy) return;
    $('policy-version').textContent = policy.version
      ? `Version ${policy.version} · updated ${when.format(new Date(policy.updatedAt))}. Every Playbook result carries pass, warn, or block.`
      : 'No rules yet. Agent Guard still applies its default rules.';
    if (!policy.rules.length) {
      $('policy-rules').replaceChildren(node('p', 'No rules. Add one below or use the recommended set.', 'dash-empty'));
      return;
    }
    $('policy-rules').replaceChildren(table(['Rule', 'When', 'Applies to', 'Then', ''], policy.rules.map((rule) => [
      node('code', rule.id), CONDITION_LABELS[Object.keys(rule.when).find((key) => CONDITION_LABELS[key])]?.(rule.when) ?? '—',
      rule.playbooks ? rule.playbooks.map(playbookName).join(', ') : 'All Playbooks',
      node('span', rule.action === 'block' ? 'Block' : 'Warn', `dash-verdict is-${rule.action === 'block' ? 'deny' : 'review'}`),
      button('Remove', () => savePolicy(policy.rules.filter(({ id }) => id !== rule.id), `Removed ${rule.id}.`)),
    ]), 'Policy rules'));
  }

  async function savePolicy(rules, message) {
    const generation = getEpoch();
    $('policy-error').textContent = '';
    try {
      const { policy } = await accountApi('/v1/policy', { method: 'PUT', body: { rules } });
      if (generation !== getEpoch()) return;
      state.policy = policy;
      renderPolicy();
      $('policy-status').textContent = message;
    } catch (error) {
      if (generation === getEpoch()) $('policy-error').textContent = error.message;
    }
  }

  function readRule() {
    const id = $('rule-id').value.trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(id)) throw new Error('Name the rule with letters, numbers, - or _.');
    if (state.policy?.rules.some((rule) => rule.id === id)) throw new Error('A rule with this name exists.');
    const condition = $('rule-condition').value;
    const whenClause = condition === 'riskLevelAtLeast' ? { riskLevelAtLeast: $('rule-risk').value }
      : condition === 'signal' ? { signal: $('rule-signal').value.trim(), severityAtLeast: $('rule-severity').value }
        : condition === 'status' ? { status: 'partial' } : { checkDisagrees: true };
    if (condition === 'signal' && !/^[a-z0-9][a-z0-9_:.-]{0,95}$/i.test(whenClause.signal)) throw new Error('Enter a signal ID, such as mint_authority.');
    const playbook = $('rule-playbook').value;
    return { id, action: $('rule-action').value, ...(playbook && { playbooks: [playbook] }), when: whenClause };
  }

  function syncConditionFields() {
    const condition = $('rule-condition').value;
    $('rule-risk-field').hidden = condition !== 'riskLevelAtLeast';
    $('rule-signal-field').hidden = condition !== 'signal';
    $('rule-severity-field').hidden = condition !== 'signal';
  }

  function renderWatches() {
    const watches = state.watches;
    if (!watches) return;
    $('watch-count').textContent = `${watches.length} of 10`;
    if (!watches.length) {
      $('watch-list').replaceChildren(node('p', 'No watches. Create one below to re-run a Playbook on a schedule.', 'dash-empty'));
      return;
    }
    $('watch-list').replaceChildren(table(['Playbook', 'Subject', 'Every', 'Notify', 'Last run', 'State', ''], watches.map((watch) => {
      const actions = node('div', null, 'dash-action-row');
      actions.append(
        button(watch.status === 'active' ? 'Pause' : 'Resume', () => watchAction(watch, watch.status === 'active' ? 'pause' : 'resume')),
        button('Delete', () => watchAction(watch, 'delete')),
      );
      const last = node('div');
      last.append(stamp(watch.lastRunAt), node('small', watch.lastOutcome ? ` · ${watch.lastOutcome.toLowerCase().replaceAll('_', ' ')}` : ''));
      const stateCell = node('span', watch.status === 'active' ? 'Active' : `Paused${watch.pauseReason ? ` (${watch.pauseReason.toLowerCase().replaceAll('_', ' ')})` : ''}`, `dash-state is-${watch.status === 'active' ? 'complete' : 'neutral'}`);
      return [playbookName(watch.toolId), summarizeArguments(watch.arguments), INTERVALS[watch.intervalMinutes] ?? `${watch.intervalMinutes} min`,
        `${NOTIFY[watch.notify]}${watch.webhook ? ` → ${new URL(watch.webhook.url).host}` : ''}`, last, stateCell, actions];
    }), 'Watches'));
  }

  async function watchAction(watch, action) {
    const generation = getEpoch();
    $('watch-error').textContent = '';
    if (action === 'delete' && !window.confirm(`Delete the ${playbookName(watch.toolId)} watch? Its delivery log is deleted too.`)) return;
    try {
      if (action === 'delete') await accountApi(`/v1/watches/${encodeURIComponent(watch.id)}`, { method: 'DELETE' });
      else await accountApi(`/v1/watches/${encodeURIComponent(watch.id)}/${action}`, { method: 'POST', body: {} });
      if (generation === getEpoch()) await loadWatches();
    } catch (error) {
      if (generation === getEpoch()) $('watch-error').textContent = error.message;
    }
  }

  async function loadWatches() {
    try {
      const { watches } = await accountApi('/v1/watches');
      state.watches = watches;
      renderWatches();
    } catch (error) {
      $('watch-list').replaceChildren(node('p', error.status === 404 ? 'Watches are turned off on this gateway.' : error.message, 'dash-empty'));
    }
  }

  async function load(force = false) {
    if (state.loading && !force) return state.loading;
    const generation = getEpoch();
    state.loading = (async () => {
      try {
        await loadPlaybooks();
        const [{ policy }] = await Promise.all([accountApi('/v1/policy'), loadWatches()]);
        if (generation !== getEpoch()) return;
        state.policy = policy;
        renderPolicy();
      } catch (error) {
        if (generation === getEpoch()) $('policy-rules').replaceChildren(node('p', error.message, 'dash-empty'));
      } finally {
        state.loading = null;
      }
    })();
    return state.loading;
  }

  function reset() {
    state.policy = null;
    state.watches = null;
    $('watch-secret').hidden = true;
    $('watch-secret-value').value = '';
  }

  async function verify(payload) {
    return api('/v1/attestations/verify', { method: 'POST', body: payload });
  }

  // Extra sections for the run receipt dialog.
  async function renderReceiptExtras(run, root, isCurrent) {
    const result = run.result;
    if (result?.decision) {
      const section = node('section');
      const verdict = node('p');
      verdict.append('Agent Guard verdict: ', node('strong', result.decision.verdict, `dash-verdict is-${result.decision.verdict}`));
      const reasons = node('ul', null, 'dash-reasons');
      for (const reason of result.decision.reasons ?? []) reasons.append(node('li', reason));
      section.append(node('h3', 'Decision'), verdict, reasons);
      root.append(section);
    }
    if (result?.policy) {
      const section = node('section');
      const line = node('p');
      const verdict = { pass: 'allow', warn: 'review', block: 'deny' }[result.policy.outcome];
      line.append(`Workspace policy v${result.policy.version}: `, node('strong', result.policy.outcome, `dash-verdict is-${verdict}`));
      const reasons = node('ul', null, 'dash-reasons');
      for (const match of result.policy.matched ?? []) reasons.append(node('li', `${match.ruleId} (${match.action}): ${match.reason}`));
      section.append(node('h3', 'Policy'), line, reasons);
      root.append(section);
    }
    if (run.attestation) {
      const section = node('section');
      const status = node('span', '', 'dash-muted');
      status.setAttribute('role', 'status');
      const check = button('Verify signature', async () => {
        check.disabled = true;
        status.textContent = ' Checking…';
        try {
          const outcome = await verify({ attestation: run.attestation, ...(run.result != null && { result: run.result }) });
          if (!isCurrent()) return;
          status.textContent = outcome.valid
            ? ` Valid${outcome.resultMatches === undefined ? '' : outcome.resultMatches ? '; the result matches' : '; the result does not match'}.`
            : ` Not valid (${outcome.reason}).`;
        } catch (error) {
          if (isCurrent()) status.textContent = ` ${error.message}`;
        } finally {
          check.disabled = false;
        }
      }, 'button');
      const line = node('p', `Ed25519 · key ${run.attestation.kid} · signed ${when.format(new Date(run.attestation.signedAt))}`);
      const copy = button('Copy attestation', () => copyText(JSON.stringify(run.attestation), copy, 'Copy attestation'), 'button');
      const actions = node('div', null, 'dash-action-row');
      actions.append(check, copy, status);
      section.append(node('h3', 'Signed receipt'), line, actions);
      root.append(section);
    }
    if (result?.data?.playbook && ['complete', 'partial'].includes(run.status)) {
      const section = node('section');
      section.append(node('h3', 'What changed'), node('p', 'Loading…', 'dash-muted'));
      root.append(section);
      try {
        const { diff } = await accountApi(`/v1/runs/${encodeURIComponent(run.id)}/diff`);
        if (!isCurrent()) return;
        const body = [];
        if (!diff.previousRunId) body.push(node('p', 'This is the first run of this Playbook on this subject.', 'dash-muted'));
        else {
          const list = node('ul', null, 'dash-diff');
          list.append(node('li', `Compared with the run on ${when.format(new Date(diff.previousAt))}.`));
          if (diff.riskLevel.from !== diff.riskLevel.to) list.append(node('li', `Risk level: ${diff.riskLevel.from} → ${diff.riskLevel.to}`));
          for (const item of diff.signals.added) list.append(node('li', `New: ${item.id} (${item.severity})`));
          for (const item of diff.signals.removed) list.append(node('li', `Gone: ${item.id}`));
          for (const item of diff.signals.changed.filter(({ severityChanged }) => severityChanged)) list.append(node('li', `${item.id}: ${item.from.severity} → ${item.to.severity}`));
          for (const item of diff.checks) list.append(node('li', `Check ${item.field}${item.subject ? ` (${item.subject})` : ''}: ${item.from ? 'agreed' : 'disagreed'} → ${item.to ? 'agrees' : 'disagrees'}`));
          if (!diff.changed) list.append(node('li', 'Nothing material changed.'));
          body.push(list);
        }
        section.replaceChildren(node('h3', 'What changed'), ...body);
      } catch (error) {
        if (isCurrent()) section.replaceChildren(node('h3', 'What changed'), node('p', error.code === 'HISTORY_NOT_FOUND' ? 'No history is kept for this run.' : error.message, 'dash-muted'));
      }
    }
  }

  function bind() {
    $('rule-condition').addEventListener('change', syncConditionFields);
    syncConditionFields();
    $('policy-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      $('policy-error').textContent = '';
      $('policy-status').textContent = '';
      let rule;
      try {
        rule = readRule();
      } catch (error) {
        $('policy-error').textContent = error.message;
        return;
      }
      await savePolicy([...(state.policy?.rules ?? []), rule], `Added ${rule.id}.`);
      if (!$('policy-error').textContent) $('rule-id').value = '';
    });
    $('policy-recommended').addEventListener('click', () => {
      const existing = new Set((state.policy?.rules ?? []).map(({ id }) => id));
      const added = RECOMMENDED_RULES.filter(({ id }) => !existing.has(id));
      if (!added.length) {
        $('policy-status').textContent = 'The recommended rules are already in place.';
        return;
      }
      savePolicy([...(state.policy?.rules ?? []), ...added], `Added ${added.length} recommended rule${added.length === 1 ? '' : 's'}.`);
    });
    $('watch-playbook').addEventListener('change', fillWatchExample);
    $('watch-interval').addEventListener('change', renderWatchCost);
    $('watch-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const generation = getEpoch();
      $('watch-error').textContent = '';
      let args;
      try {
        args = JSON.parse($('watch-arguments').value || '{}');
      } catch {
        $('watch-error').textContent = 'Arguments must be valid JSON.';
        return;
      }
      const webhookUrl = $('watch-webhook').value.trim();
      const submit = event.submitter ?? $('watch-form').querySelector('[type="submit"]');
      submit.disabled = true;
      try {
        const created = await accountApi('/v1/watches', {
          method: 'POST',
          body: { toolId: $('watch-playbook').value, arguments: args, intervalMinutes: Number($('watch-interval').value), notify: $('watch-notify').value, ...(webhookUrl && { webhookUrl }) },
        });
        if (generation !== getEpoch()) return;
        $('watch-webhook').value = '';
        if (created.webhookSecret) {
          $('watch-secret-value').value = created.webhookSecret;
          $('watch-secret').hidden = false;
          $('watch-secret-title').focus();
        }
        await loadWatches();
      } catch (error) {
        if (generation === getEpoch()) $('watch-error').textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });
    $('watch-secret-copy').addEventListener('click', (event) => copyText($('watch-secret-value').value, event.currentTarget, 'Copy secret'));
    $('watch-secret-dismiss').addEventListener('click', () => {
      $('watch-secret').hidden = true;
      $('watch-secret-value').value = '';
    });
    $('verify-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      $('verify-error').textContent = '';
      $('verify-status').textContent = '';
      let input;
      try {
        input = JSON.parse($('verify-input').value);
      } catch {
        $('verify-error').textContent = 'Paste the JSON of a run receipt or an attestation.';
        return;
      }
      const source = input?.run ?? input;
      const payload = source?.attestation
        ? { attestation: source.attestation, ...(Object.hasOwn(source, 'result') && { result: source.result }) }
        : source?.signature && source?.payload ? { attestation: source } : null;
      if (!payload) {
        $('verify-error').textContent = 'No attestation found in that JSON.';
        return;
      }
      try {
        const outcome = await verify(payload);
        $('verify-status').textContent = outcome.valid
          ? `Valid signature from key ${payload.attestation.kid}.${outcome.resultMatches === undefined ? ' Include the result to check it too.' : outcome.resultMatches ? ' The result matches what TracePier signed.' : ' The result does not match what TracePier signed.'}`
          : `Not valid: ${outcome.reason.replaceAll('_', ' ')}.`;
      } catch (error) {
        $('verify-error').textContent = error.message;
      }
    });
  }

  bind();
  return { load, reset, renderReceiptExtras };
}
