// Both the embedded app and its dashboard host restrict follow-ups to these read-only V1 Playbooks.
export const RECEIPT_ACTIONS = Object.freeze([
  'check_call', 'second_wave', 'launch_triage', 'token_safety', 'still_in', 'price_exit',
  'fee_pools', 'market_outlook', 'compare_ranges', 'trade_or_lp', 'reset_or_wait', 'lp_session',
  'fees_vs_hold', 'keep_up', 'what_changed', 'price_sanity', 'pool_move_explain',
].map(name => 'pb.solana.' + name));

// The live API normally omits mode. A dashboard session always runs live, so even an
// otherwise valid test receipt must never grant the iframe a live tools capability.
export function receiptMode(run) {
  const bill = run?.billing;
  if (typeof run?.id !== 'string' || !run.id || typeof run.toolId !== 'string' || !run.toolId.startsWith('pb.solana.') ||
      run.toolId !== run.result?.data?.playbook?.id ||
      !['complete', 'partial'].includes(run.status) || !['complete', 'partial', 'no_data'].includes(run.result.data.status) ||
      bill?.chargedMicros !== 0 || bill.priceMicros !== 0 || bill.maxCostMicros !== 0) return null;
  if (run.mode === 'test' && run.result.sandbox === true && bill.pricingVersion === 'sandbox') return 'test';
  if ((run.mode === undefined || run.mode === 'live') && (run.result.sandbox === undefined || run.result.sandbox === false) &&
      typeof bill.pricingVersion === 'string' && bill.pricingVersion.endsWith('-v1-free')) return 'live';
  return null;
}

const record = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const requestId = id => Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0 && id.length <= 128);

function validCall(params) {
  if (params?.name !== 'run_playbook' || !record(params.arguments)) return false;
  const { playbookId, arguments: args, maxCostMicros, idempotencyKey, expectedMode } = params.arguments;
  return (expectedMode === undefined || expectedMode === 'live') && RECEIPT_ACTIONS.includes(playbookId) && maxCostMicros === 0 &&
    typeof idempotencyKey === 'string' && /^[\x21-\x7e]{1,128}$/.test(idempotencyKey) &&
    record(args) && (playbookId !== 'pb.solana.what_changed' ||
      (RECEIPT_ACTIONS.includes(args.playbookId) && args.playbookId !== playbookId && record(args.arguments) &&
        !Object.hasOwn(args.arguments, 'format')));
}

// Use the same card that an MCP Apps host receives, inside the dashboard or on the landing page.
// onReady runs once the card has drawn the result and reported its height.
export function mountReceiptCard(parent, run, {
  className = 'dash-receipt-card', hostName = 'TracePier dashboard', title = 'Playbook result', onReady, runPlaybook, onReceipt,
} = {}) {
  const frame = document.createElement('iframe');
  frame.title = title;
  frame.className = className;
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = '/run-card/frame';
  frame.height = 260;
  const controller = new AbortController();
  const interactive = typeof runPlaybook === 'function' && receiptMode(run) === 'live';
  const receipts = new Map([[run.id, run]]);
  const requests = new Map();
  let connected = false;
  let initialized = false;
  let running = false;
  const timeout = setTimeout(() => {
    controller.abort();
    frame.remove();
  }, 8000);
  const post = (message) => {
    if (!controller.signal.aborted) frame.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*');
  };
  async function execute({ id, params }) {
    if (!requestId(id)) return;
    const refuse = (message, code = -32602) => post({ id, error: { code, message } });
    if (!interactive || !initialized) return refuse('This receipt is read-only.', -32601);
    if (!validCall(params)) return refuse('Only supported free Playbooks can run here.');
    if (running) return refuse('Another check is in progress.', -32000);
    const { playbookId, arguments: args, idempotencyKey } = params.arguments;
    // Construct a fresh REST body, never forward methods, headers, URLs or a caller-selected price.
    const body = { playbookId, arguments: args, maxCostMicros: 0 };
    let fingerprint;
    try { fingerprint = JSON.stringify(body); } catch { return refuse('Invalid Playbook inputs.'); }
    if (fingerprint.length > 32768) return refuse('Playbook inputs are too large.');
    if (requests.has(idempotencyKey) && requests.get(idempotencyKey) !== fingerprint) {
      return refuse('Retry with the original inputs.');
    }
    requests.set(idempotencyKey, fingerprint);
    running = true;
    try {
      const { run: next, replayed } = await runPlaybook(body, idempotencyKey, controller.signal);
      if (controller.signal.aborted) return;
      if (next?.toolId !== playbookId || receiptMode(next) !== 'live') return refuse('The new receipt could not be confirmed.', -32000);
      receipts.set(next.id, next);
      const structuredContent = { run: next, replayed: replayed === true };
      post({ id, result: { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] } });
    } catch (error) {
      refuse(error?.status === 429 ? 'Too many checks. Wait a moment and retry.' : 'Could not run this check. Try again.', -32000);
    } finally {
      running = false;
    }
  }
  window.addEventListener('message', ({ source, origin, data }) => {
    if (origin !== 'null' || !source || source !== frame.contentWindow || data?.jsonrpc !== '2.0') return;
    switch (data.method) {
      case 'ui/initialize':
        if (connected || !requestId(data.id)) return;
        connected = true;
        post({ id: data.id, result: {
          protocolVersion: data.params?.protocolVersion,
          hostInfo: { name: hostName, version: '1' },
          hostCapabilities: interactive ? { serverTools: {} } : {},
          hostContext: interactive ? {} : { tracepierReadOnly: true, nodexReadOnly: true },
        } });
        break;
      case 'ui/notifications/initialized':
        if (!connected || initialized) return;
        initialized = true;
        clearTimeout(timeout);
        post({ method: 'ui/notifications/tool-result', params: { structuredContent: { run } } });
        break;
      case 'tools/call':
        void execute(data);
        break;
      case 'ui/notifications/tracepier-receipt':
      case 'ui/notifications/nodex-receipt': {
        // Back navigation can select only receipts previously delivered to this iframe.
        const selected = receipts.get(data.params?.runId);
        if (initialized && interactive && selected) onReceipt?.(selected);
        break;
      }
      case 'ui/notifications/size-changed':
        if (initialized && Number.isFinite(data.params?.height)) {
          frame.height = Math.max(140, Math.min(2400, Math.ceil(data.params.height)));
          onReady?.(frame);
          onReady = null;
        }
        break;
    }
  }, { signal: controller.signal });
  parent.prepend(frame);
  return () => {
    clearTimeout(timeout);
    controller.abort();
    frame.remove();
  };
}
