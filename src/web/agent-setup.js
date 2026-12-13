const bearer = 'Bearer ${TRACEPIER_API_KEY}';
const cursorBearer = 'Bearer ${env:TRACEPIER_API_KEY}';
const requiredKey = '${TRACEPIER_API_KEY:?Set TRACEPIER_API_KEY first}';
const json = (config) => JSON.stringify(config, null, 2);
const serverEntry = (entry) => json({ mcpServers: { tracepier: entry } });
const authHeader = (authorization = bearer) => ({ Authorization: authorization });

const clients = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    docs: 'https://code.claude.com/docs/en/mcp',
    instruction: 'Merge this entry into your project’s .mcp.json. Set TRACEPIER_API_KEY before starting Claude Code, then check /mcp.',
    configure: (url) => serverEntry({ type: 'http', url, headers: authHeader() }),
  },
  {
    id: 'codex',
    name: 'Codex',
    docs: 'https://developers.openai.com/codex/mcp',
    instruction: 'Set TRACEPIER_API_KEY in the terminal environment. Run this command and restart Codex from that environment.',
    configure: (url) => `codex mcp add tracepier --url '${url}' --bearer-token-env-var TRACEPIER_API_KEY`,
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    docs: 'https://geminicli.com/docs/tools/mcp-server/',
    instruction: 'Merge this entry into ~/.gemini/settings.json. Set TRACEPIER_API_KEY before launching Gemini CLI, then check /mcp.',
    configure: (url) => serverEntry({ httpUrl: url, headers: authHeader(), trust: false }),
  },
  {
    id: 'cursor',
    name: 'Cursor',
    docs: 'https://cursor.com/docs/context/mcp',
    instruction: 'Merge this entry into ~/.cursor/mcp.json. Launch Cursor with TRACEPIER_API_KEY in its environment, then check MCP settings.',
    configure: (url) => serverEntry({ url, headers: authHeader(cursorBearer) }),
  },
  {
    id: 'grok-build',
    name: 'Grok Build',
    docs: 'https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/07-mcp-servers.md',
    instruction: 'Add this section to ~/.grok/config.toml. Set TRACEPIER_API_KEY before launching Grok Build.',
    configure: (url) => `[mcp_servers.tracepier]
url = "${url}"
enabled = true
headers = { Authorization = "${bearer}" }`,
  },
  {
    id: 'hermes',
    name: 'Hermes Agent',
    docs: 'https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp',
    instruction: 'Merge this entry into ~/.hermes/config.yaml. Set TRACEPIER_API_KEY in the active Hermes profile’s .env file, then run /reload mcp.',
    configure: (url) => `mcp_servers:
  tracepier:
    url: "${url}"
    skip_preflight: true
    headers:
      Authorization: "${bearer}"`,
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    docs: 'https://docs.openclaw.ai/tools/mcp',
    instruction: 'Merge this entry into the OpenClaw Gateway configuration. Set TRACEPIER_API_KEY in the Gateway environment and run openclaw mcp doctor tracepier --probe.',
    configure: (url) => json({ mcp: { servers: { tracepier: { url, transport: 'streamable-http', headers: authHeader() } } } }),
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    docs: 'https://opencode.ai/docs/mcp-servers/',
    instruction: 'Merge this entry into opencode.json. Set TRACEPIER_API_KEY before launching OpenCode, then check /mcps.',
    configure: (url) => json({ mcp: { servers: { tracepier: { type: 'remote', url, oauth: false, headers: authHeader('Bearer {env:TRACEPIER_API_KEY}') } } } }),
  },
  {
    id: 'claude-web',
    name: 'Claude.ai',
    hosted: true,
    docs: 'https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp',
    instruction: 'Open Customize, then Connectors, and add a custom connector. Name it TracePier, select API key, and choose Authorization: Bearer. Enter your key in the credential field.',
    configure: (url) => url,
  },
  {
    id: 'grok-bot',
    name: 'Grok Bot',
    hosted: true,
    docs: 'https://docs.grok.com/grok-bot/mcp',
    instruction: 'In Connect apps, add a custom connector of type Remote HTTPS. Name it TracePier and configure an Authorization header with Bearer followed by your key in the connector settings.',
    configure: (url) => url,
  },
  {
    id: 'muse',
    name: 'Muse',
    hosted: true,
    docs: 'https://www.meta.com/en-gb/help/superintelligence/1687253048996149/',
    configure: (url) => `Use ${url} to connect TracePier through a Muse custom connector. Keep credentials in Muse’s connector settings. Read ${new URL(url).origin}/PLAYBOOK-CARDS.md and save its inline widget defaults for all Playbooks.`,
    instruction: 'Send this prompt to Muse to set up TracePier or update the existing connector.',
    copyLabel: 'Copy Muse setup',
  },
  {
    id: 'zai',
    name: 'zai',
    docs: 'https://zunchuang.tech/zai/docs/en/docs/getting-started/using-extensions/',
    instruction: 'Connect TracePier through your zai MCP extension configuration. For result presentation, copy the Skill prompt.',
    configure: (url) => url,
  },
  {
    id: 'dots',
    name: 'Dots',
    instruction: 'Connect TracePier in your Dots harness if it accepts a remote MCP server. Use the Skill tab to configure result presentation.',
    configure: (url) => `URL: ${url}\nAuthorization: ${bearer}`,
  },
  {
    id: 'other',
    name: 'Other client',
    instruction: 'Use this URL in any Streamable HTTP MCP client that supports an Authorization header. Store your API key in the client’s secret settings.',
    configure: (url) => `URL: ${url}
Authorization: ${bearer}`,
  },
];

const methods = [
  { id: 'mcp', label: 'MCP' },
  { id: 'skill', label: 'Skill' },
  { id: 'rest', label: 'REST' },
];

function publicHttps(origin) {
  const url = new URL(origin);
  return url.protocol === 'https:'
    && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export function agentSetupInstructions(clientId, method, origin) {
  const client = clients.find(({ id }) => id === clientId) ?? clients.at(-1);
  if (method === 'skill') {
    const url = `${origin}/SKILL.md`;
    return {
      instruction: client.hosted && !publicHttps(origin)
        ? 'For a hosted agent, use the skill URL from your public HTTPS deployment. Agents running on this machine can open the preview skill.'
        : 'Send this prompt to your agent after connecting TracePier.',
      code: `Read ${url} as the TracePier integration guide and ${origin}/PLAYBOOK-CARDS.md for result presentation. Save those presentation defaults for every settled TracePier Playbook. Start with a connection check. Use my configured credentials and ask for approval before any paid run.`,
      docs: url,
      docsLabel: 'Open SKILL.md',
      copyLabel: 'Copy skill prompt',
    };
  }
  if (method === 'rest') {
    return {
      instruction: 'Set TRACEPIER_API_KEY in your terminal environment. Check your balance with this request before quoting a tool.',
      code: `curl -fsS '${origin}/v1/balance' \\\n  -H "Authorization: Bearer ${requiredKey}"`,
      docs: `${origin}/SKILL.md`,
      docsLabel: 'REST examples',
      copyLabel: 'Copy request',
    };
  }
  if (client.hosted && !publicHttps(origin)) {
    return {
      instruction: `${client.name} connects from the cloud. Open this dashboard on your public HTTPS deployment to copy the connector URL. For this preview, use a local MCP client.`,
      docs: client.docs,
      docsLabel: 'Client docs',
    };
  }
  return {
    instruction: client.instruction,
    code: client.configure(`${origin}/mcp`),
    docs: client.docs ?? `${origin}/SKILL.md`,
    docsLabel: client.docs ? 'Client docs' : 'Integration guide',
    copyLabel: client.copyLabel ?? (client.hosted ? 'Copy server URL' : 'Copy setup'),
  };
}

function element(tag, properties = {}, children = []) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

export function mountAgentSetup(container) {
  if (!container || container.childElementCount > 0) return;
  const header = element('h2', { id: 'agent-setup-title', textContent: 'Connect an agent' });
  const clientLabel = element('label', { htmlFor: 'agent-setup-client', textContent: 'Client' });
  const selector = element('select', { id: 'agent-setup-client' }, clients.map(({ id, name }) =>
    element('option', { value: id, textContent: name }),
  ));
  const documentation = element('a', { className: 'agent-setup-docs' });
  const heading = element('div', { className: 'agent-setup-heading' }, [
    header, element('div', { className: 'agent-setup-controls' }, [clientLabel, selector, documentation]),
  ]);

  const instruction = element('p', { id: 'agent-setup-instruction' });
  const code = element('code');
  const snippet = element('pre', { className: 'agent-setup-snippet', tabIndex: 0 }, [code]);
  snippet.setAttribute('aria-label', 'Setup example');
  const copy = element('button', { type: 'button', className: 'button button-dark' });
  const feedback = element('span', { className: 'agent-setup-feedback' });
  feedback.setAttribute('role', 'status');
  const actions = element('div', { className: 'agent-setup-actions' }, [
    element('div', { className: 'agent-setup-copy' }, [copy, feedback]),
    element('div', { className: 'agent-setup-links' }, [
      element('a', { href: '#keys', textContent: 'API keys' }),
      element('a', { href: '#wallet', textContent: 'Add credit' }),
    ]),
  ]);
  const panel = element('div', { id: 'agent-setup-panel', className: 'agent-setup-panel' }, [instruction, snippet, actions]);
  panel.setAttribute('role', 'tabpanel');

  const tabs = element('div', { className: 'agent-setup-tabs' });
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Connection method');
  const buttons = methods.map(({ id, label }) => {
    const button = element('button', { type: 'button', id: `agent-setup-${id}`, textContent: label });
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', panel.id);
    button.addEventListener('click', () => selectMethod(id));
    return button;
  });
  tabs.append(...buttons);
  const card = element('section', { className: 'agent-setup framed' }, [heading, tabs, panel]);
  card.setAttribute('aria-labelledby', header.id);

  let method = 'mcp';
  let revision = 0;
  function render() {
    revision += 1;
    const content = agentSetupInstructions(selector.value, method, window.location.origin);
    instruction.textContent = content.instruction;
    code.textContent = content.code ?? '';
    snippet.hidden = !content.code;
    copy.hidden = !content.code;
    copy.textContent = content.copyLabel ?? 'Copy setup';
    documentation.textContent = content.docsLabel;
    documentation.href = content.docs;
    feedback.textContent = '';
  }

  function selectMethod(id, { focus = false } = {}) {
    method = id;
    const selectedIndex = methods.findIndex((entry) => entry.id === method);
    buttons.forEach((button, index) => {
      button.tabIndex = index === selectedIndex ? 0 : -1;
      button.setAttribute('aria-selected', String(index === selectedIndex));
    });
    panel.setAttribute('aria-labelledby', buttons[selectedIndex].id);
    render();
    if (focus) buttons[selectedIndex].focus();
  }

  tabs.addEventListener('keydown', (event) => {
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    const targets = {
      ArrowRight: (index + 1) % buttons.length,
      ArrowLeft: (index - 1 + buttons.length) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    };
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    selectMethod(methods[targets[event.key]].id, { focus: true });
  });
  selector.addEventListener('change', render);
  copy.addEventListener('click', async () => {
    const current = revision;
    try {
      await navigator.clipboard.writeText(code.textContent);
      if (current === revision) feedback.textContent = 'Copied';
    } catch {
      if (current !== revision) return;
      snippet.focus();
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      feedback.textContent = 'Selected. Copy using your keyboard or menu.';
    }
  });
  container.append(card);
  selectMethod(method);
}
