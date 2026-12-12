// Use the same card that an MCP Apps host receives, inside the dashboard or on the landing page.
// onReady runs once the card has drawn the result and reported its height.
export function mountReceiptCard(parent, run, { className = 'dash-receipt-card', hostName = 'NodeX dashboard', title = 'Playbook result', onReady } = {}) {
  const frame = document.createElement('iframe');
  frame.title = title;
  frame.className = className;
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = '/run-card/frame';
  frame.height = 260;
  const controller = new AbortController();
  let initialized = false;
  const timeout = setTimeout(() => {
    controller.abort();
    frame.remove();
  }, 8000);
  const post = (message) => frame.contentWindow?.postMessage({ jsonrpc: '2.0', ...message }, '*');
  window.addEventListener('message', ({ source, origin, data }) => {
    if (origin !== 'null' || source !== frame.contentWindow || data?.jsonrpc !== '2.0') return;
    switch (data.method) {
      case 'ui/initialize':
        post({ id: data.id, result: {
          protocolVersion: data.params?.protocolVersion,
          hostInfo: { name: hostName, version: '1' },
          hostCapabilities: {},
          hostContext: {},
        } });
        break;
      case 'ui/notifications/initialized':
        if (initialized) return;
        initialized = true;
        clearTimeout(timeout);
        post({ method: 'ui/notifications/tool-result', params: { structuredContent: { run } } });
        break;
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
