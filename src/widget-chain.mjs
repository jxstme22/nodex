import { actionPrompt, address, canCall, createChain, receiptMode, relatedActions } from './widget-actions.mjs';
import { renderTrenching } from './widget-trenching.mjs';
import { renderMeteora } from './widget-meteora.mjs';

const RESEARCH_BASE = 'pb.solana.';
const compactLP = new Set(['fee_pools', 'trade_or_lp', 'compare_ranges', 'reset_or_wait']);
const listDetails = new Set(['Shortlisted pools', 'Last 5 minutes', 'Buying activity', 'Pool checks', 'Candidate pools']);
const lpDetails = new Set(['Recent pool activity', 'Active liquidity', 'Range outcomes in SOL', 'Position outcomes in SOL', 'Outcomes in SOL']);
const validReceiptId = id => typeof id === 'string' && /^[a-fA-F0-9-]{36}$/.test(id);

// The host is the only transport. No client credential or provider URL reaches the app.
export function mountChain({ request, post, unpack, draw, node, byId, format }) {
  let host;
  const nav = byId('trail');
  const notice = byId('action-note');
  const dashboard = byId('dashboard');
  const chain = createChain({
    invoke: params => request('tools/call', params, 60000),
    unpack, changed: navigate,
  });

  function hideNotice() {
    notice.hidden = true;
    notice.replaceChildren();
  }
  // A prepared question or retry applies only to the selection that made it.
  dashboard.addEventListener('input', hideNotice);
  dashboard.addEventListener('click', event => {
    if (event.target.closest('button:not([data-playbook])')) hideNotice();
  }, true);

  function clear() {
    hideNotice();
    nav.replaceChildren();
    nav.hidden = true;
    nav.inert = false;
    dashboard.inert = false;
  }

  function navigate(entry, previous) {
    clear();
    if (previous) {
      const back = node('button', 'nx-back', 'Back to ' + previous.run.toolName);
      back.type = 'button';
      back.addEventListener('click', () => chain.back());
      nav.append(back);
      if (chain.depth > 2) {
        const home = node('button', 'nx-back', 'Start over');
        home.type = 'button';
        home.addEventListener('click', () => chain.back(true));
        nav.append(home);
      }
      nav.hidden = false;
    }
    draw(entry.result);
    // Tell the host only which receipt is visible. The model can retrieve it
    // on a later turn through the normal permission-checked get_run_receipt.
    const runId = entry.run.id;
    if (['TracePier dashboard', 'NodeX dashboard'].includes(host?.hostInfo?.name)) {
      post({ method: host.hostInfo.name === 'TracePier dashboard' ? 'ui/notifications/tracepier-receipt' : 'ui/notifications/nodex-receipt', params: { runId } });
    } else if (validReceiptId(runId) && host?.hostCapabilities?.updateModelContext?.text) {
      request('ui/update-model-context', { content: [{ type: 'text',
        text: 'The displayed TracePier result is receipt ' + runId + '. Use get_run_receipt for follow-up questions about it.' }] }, 5000).catch(() => {});
    }
    const focus = entry.trigger?.isConnected ? entry.trigger : byId('title');
    focus.focus({ preventScroll:true });
    if (focus === byId('title') && !nav.hidden) nav.scrollIntoView({ block:'start' });
    else focus.scrollIntoView({ block:'nearest' });
  }

  function instructions(call, reason, retry) {
    const prompt = actionPrompt(call, receiptMode(chain.current.run));
    const area = node('textarea', 'tc-prompt');
    area.setAttribute('aria-label', 'Follow-up for your agent');
    area.readOnly = true;
    area.rows = 3;
    area.value = prompt;
    const buttons = node('div', 'tc-follow');
    const copy = node('button', 'nx-action', 'Copy question');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(prompt);
        copy.textContent = 'Copied';
      } catch {
        area.focus();
        area.select();
        copy.textContent = 'Select and copy';
      }
    });
    if (retry) {
      const again = node('button', 'nx-action nx-primary', 'Retry');
      again.type = 'button';
      again.addEventListener('click', () => execute(call, chain.current.trigger));
      buttons.append(again);
    }
    const close = node('button', 'nx-action', 'Dismiss');
    close.type = 'button';
    close.addEventListener('click', () => {
      notice.hidden = true;
      notice.replaceChildren();
      chain.current?.trigger?.focus();
    });
    buttons.append(copy, close);
    notice.replaceChildren(node('p', null, reason), area, buttons);
    notice.hidden = false;
    notice.scrollIntoView({block:'nearest'});
  }

  async function execute(call, trigger) {
    const origin = chain.current;
    if (!origin || chain.busy) return;
    origin.trigger = trigger;
    if (!canCall(host?.hostCapabilities)) {
      instructions(call, 'This app can display results. Copy the question into your agent to continue.');
      return;
    }
    // Freeze selection and inputs during the request. Preserve disabled states
    // (notably the selected timeframe) and restore the exact DOM on Back.
    dashboard.inert = true;
    nav.inert = true;
    byId('card').setAttribute('aria-busy', 'true');
    const label = trigger.textContent;
    trigger.textContent = 'Running…';
    notice.replaceChildren(node('span', null, 'Running ' + label + '…'));
    notice.hidden = false;
    try {
      await chain.execute(call);
    } catch (error) {
      const mismatch = error?.cause === 'MODE_MISMATCH';
      const unavailable = error?.code === -32601 || error?.cause === 'UNKNOWN_TOOL';
      const reason = mismatch ? 'This receipt uses a different mode. Reconnect in the original mode before continuing.'
        : unavailable ? 'This host cannot run the follow-up here. Copy the question into your agent.'
        : error?.cause === 'INVALID_RECEIPT' ? 'The returned receipt didn’t match this request. The original result is still here.'
        : error?.cause === 'TIMEOUT' ? 'The host took too long. Retry to check the same request.'
        : 'The follow-up couldn’t finish. Your current result is still here.';
      instructions(call, reason, !unavailable && !mismatch);
    } finally {
      trigger.textContent = label;
      if (origin === chain.current) {
        dashboard.inert = false;
        nav.inert = false;
        byId('card').setAttribute('aria-busy', 'false');
      }
    }
  }

  function action(label, playbookId, args, { primary = false } = {}) {
    const button = node('button', primary ? 'nx-action nx-primary' : 'nx-action', label);
    button.type = 'button';
    button.dataset.playbook = playbookId;
    button.addEventListener('click', () => {
      if (chain.busy || !button.isConnected) return;
      const input = typeof args === 'function' ? args() : args;
      if (!input) return;
      const call = chain.prepare(playbookId, input);
      if (call) execute(call, button);
    });
    return button;
  }

  function controls() {
    const entry = chain.current;
    if (!entry || !receiptMode(entry.run) || host?.hostContext?.tracepierReadOnly || host?.hostContext?.nodexReadOnly || ['TracePier landing page', 'NodeX landing page'].includes(host?.hostInfo?.name)) return null;
    if (entry.controls) return entry.controls;
    const { run } = entry;
    const { toolId } = run, data = run.result.data;
    const slug = toolId.slice(RESEARCH_BASE.length);
    const ctx = { toolId, run, data, action, address, node, ...format };
    const widget = renderTrenching(ctx) ?? renderMeteora(ctx);
    const list = widget?.classList.contains('nx-trench--list');
    const lp = !!widget && compactLP.has(slug);
    const periods = widget?.classList.contains('nx-trench--periods');
    const later = relatedActions(toolId, data);
    if (slug === 'second_wave') later.push(['Screen new launches', RESEARCH_BASE + 'launch_triage', { focus:'traders5m' }]);
    if (slug === 'launch_triage') later.push(['Find a second wave', RESEARCH_BASE + 'second_wave', {}]);
    if (slug === 'token_safety' && address(data.subject?.tokenAddress)) {
      later.push(['What changed?', RESEARCH_BASE + 'what_changed', { playbookId: toolId, arguments: { tokenAddress: data.subject.tokenAddress } }]);
    } else if (entry.input && slug !== 'what_changed') {
      later.push(['What changed?', RESEARCH_BASE + 'what_changed', { playbookId: toolId, arguments: entry.input }]);
    }
    if (!widget && !later.length) return null;
    const panel = node('div', 'nx-workspace');
    if (widget) panel.append(widget);
    if (later.length) {
      const row = node('div','tc-follow');
      if (!widget) panel.append(node('h2', null, 'Follow up'));
      for (const spec of later) row.append(action(...spec));
      panel.append(row);
    }
    if (!canCall(host?.hostCapabilities)) {
      panel.append(node('p', 'nx-help', 'Choose a follow-up to prepare a question for your agent.'));
    }
    return entry.controls = {
      panel, before: list || lp || periods, compact: lp, list, periods,
      detail: title => (list && listDetails.has(title)) || (lp && lpDetails.has(title)),
    };
  }

  return {
    connect(result) { host = result; },
    reset(result) { chain.reset(result); clear(); },
    controls,
  };
}
