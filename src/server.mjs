import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import packageInfo from '../package.json' with { type: 'json' };
import { getConfig } from './config.mjs';
import { CoinGeckoClient } from './coingecko-client.mjs';
import { AppError, asErrorResponse } from './errors.mjs';
import { CATALOG_MODE, OFFERED_TOOLS, TOOL_DEFINITIONS, executeTool, getToolDefinition, isOffered, notOfferedError, prepareTool } from './registry.mjs';
import { createAttestor, verifyAttestation } from './attestations.mjs';
import { getPolicy, getPolicyVersion, listPolicyVersions, setPolicy } from './policies.mjs';
import { ALL_SCOPES, SCOPES, grantableScopes, KEY_KINDS, KEY_MODES } from './key-scopes.mjs';
import { listAudit, pauseWorkspace, recordAudit, resumeWorkspace, workspacePause } from './workspace-controls.mjs';
import { createWebhooks, purgeWebhookHistory } from './webhooks.mjs';
import { createAgentControls } from './agent-controls.mjs';
import { createSandbox } from './sandbox.mjs';
import { workspaceAttention } from './attention.mjs';
import { createOAuth } from './oauth.mjs';
import { APPROVAL_DOMAIN } from './attestations.mjs';
import { diffRun, listSnapshots, purgeHistory } from './run-history.mjs';
import { createWatches } from './watches.mjs';
import { discoverTools } from './discovery.mjs';
import { runResearch, WORKFLOW_DEFINITIONS } from './research.mjs';
import { runSolanaPoolScout } from './workflows/solana-pool-scout.mjs';
import { runTokenDueDiligence } from './workflows/token-due-diligence.mjs';
import { runSolanaTokenProfile } from './workflows/solana-token-profile.mjs';
import { SolanaClient } from './solana-client.mjs';
import { JupiterClient } from './jupiter-client.mjs';
import { RaydiumClient } from './raydium-client.mjs';
import { createGateway } from './gateway.mjs';
import { createPayPerUse, parseRateCard } from './pay-per-use.mjs';
import { CATALOG_CATEGORIES, catalogCategory, usageRankings } from './catalog.mjs';
import { DESKS, deskFor, researchGroups } from './playbook-desks.mjs';
import { buildPlaybookSkill, PLAYBOOK_CONTRACT } from './playbooks/index.mjs';
import { createCustomerAccount, CUSTOMER_SESSION_COOKIE, CUSTOMER_SESSION_MAX_AGE } from './customer-account.mjs';
import { getCustomerBudgets, setCustomerBudgets } from './customer-controls.mjs';

const config = getConfig();
const coinGecko = new CoinGeckoClient({
  apiKey: config.apiKey,
  baseUrl: config.apiBaseUrl,
  keyHeader: config.apiKeyHeader,
});
const client = {
  get: coinGecko.get.bind(coinGecko),
  solana: new SolanaClient({ rpcUrl: config.solanaRpcUrl, publicFallback: config.solanaPublicFallback }),
  jupiter: new JupiterClient({ apiKey: config.jupiterApiKey, baseUrl: config.jupiterBaseUrl, requestsPerSecond: config.jupiterRequestsPerSecond }),
  raydium: new RaydiumClient({ enabled: config.raydiumEnabled }),
};
const providerAccess = {
  coingecko: { name: 'CoinGecko', configured: Boolean(config.apiKey), enabled: !config.gatewayDb || config.coinGeckoManaged },
  solana: { name: 'Solana RPC', configured: Boolean(config.solanaRpcUrl), enabled: true },
  jupiter: { name: 'Jupiter', configured: client.jupiter.configured, enabled: true },
  raydium: { name: 'Raydium', configured: true, enabled: client.raydium.configured },
};
let gateway = null;
let providerKeys = null;
let billing = null;
let topups = null;
let customerAccount = null;
let customerStore = null;
let attestor = null;
let watches = null;
let webhooks = null;
let agentControls = null;
let sandbox = null;
let researchTasks = null;
let eventFeed = null;
let oauth = null;
let privyBrowserModule;
const poolWatchStore = CATALOG_MODE === 'compatibility' && config.poolWatchDb
  ? new (await import('./pool-watch-store.mjs')).PoolWatchStore(config.poolWatchDb)
  : null;
if (poolWatchStore && !config.gatewayDb) client.poolWatch = poolWatchStore.forOwner('local');
if (config.rateCardJson && (!config.gatewayDb || config.gatewayDb === ':memory:')) {
  throw new Error('A persistent TRACEPIER_GATEWAY_DB is required for prepaid billing.');
}
if (config.privyAppId && !config.publicOrigin && !['127.0.0.1', '::1'].includes(config.host)) {
  throw new Error('Privy accounts need TRACEPIER_PUBLIC_ORIGIN for hosted access.');
}
if (config.privyAppId && (!config.gatewayDb || config.gatewayDb === ':memory:')) {
  throw new Error('Privy accounts require a persistent TRACEPIER_GATEWAY_DB.');
}
if ((config.fundingNetwork || (config.privyAppId && config.publicOrigin)) && !config.rateCardJson) {
  throw new Error('Hosted customer accounts and Solana top-ups require prepaid billing.');
}
if (config.signupCreditMicros && (!config.privyAppId || !config.rateCardJson)) {
  throw new Error('Signup credit requires Privy and prepaid billing.');
}
const rateCard = config.rateCardJson ? parseRateCard(config.rateCardJson) : null;
// Repository harnesses start a disposable server on an ephemeral loopback port.
const localTestFixtures = process.argv.includes('--local-test-fixtures');
if (localTestFixtures && (!['127.0.0.1', '::1'].includes(config.host) || config.port !== 0 ||
    config.publicOrigin || config.customerAccounts || config.privyAppId || config.fundingNetwork)) {
  throw new Error('Local test fixtures require an ephemeral loopback server without public accounts or payments.');
}
const paidManagedCoinGecko = rateCard && providerAccess.coingecko.configured && providerAccess.coingecko.enabled
  && OFFERED_TOOLS.some(({ id, supersededBy }) => !supersededBy && rateCard.prices.get(id) > 0);
if (paidManagedCoinGecko && config.publicOrigin && !config.allowPaidManagedCoinGecko) {
  throw new Error('Hosted paid runs on the operator CoinGecko key require CG_ALLOW_PAID_MANAGED_RUNS=true under an eligible plan.');
}
if (config.gatewayDb) {
  const { GatewayStore } = await import('./gateway-store.mjs');
  const store = new GatewayStore(config.gatewayDb, {
    resultTtlSeconds: config.resultTtlSeconds, allowTestKeys: localTestFixtures,
  });
  // Workspace CoinGecko keys belong to customer accounts, which add them from the dashboard.
  if (config.customerAccounts && CATALOG_MODE !== 'compatibility') {
    const { createProviderKeys, loadOrCreateSecret } = await import('./provider-keys.mjs');
    providerKeys = createProviderKeys({
      store,
      secret: loadOrCreateSecret(config.providerKeySecretFile || (config.gatewayDb === ':memory:' ? '' : join(dirname(config.gatewayDb), 'provider-keys.secret'))),
    });
  }
  gateway = createGateway({ store, client, access: providerAccess, providerKeys, poolWatchStore });
  customerStore = store;
  let privyIdentity;
  if (config.privyAppId) {
    const { createPrivyIdentity, buildPrivyBrowserModule } = await import('./privy-auth.mjs');
    privyIdentity = createPrivyIdentity({
      store, appId: config.privyAppId, appSecret: config.privyAppSecret, monthlyLimit: 1_000,
      signupCreditMicros: config.signupCreditMicros,
    });
    privyBrowserModule = buildPrivyBrowserModule;
  }
  customerAccount = createCustomerAccount({ store, privyIdentity });
  if (rateCard) {
    attestor = createAttestor({
      keyPath: config.attestationKeyFile || (config.gatewayDb === ':memory:' ? '' : join(dirname(config.gatewayDb), 'attestation-ed25519.pem')),
      issuer: config.publicOrigin,
    });
    webhooks = createWebhooks({
      store, onError: logInternalError,
      watchDeliveryState: (keyId, watchId, event) => watches?.deliveryState(keyId, watchId, event) ?? 'hold',
    });
    // Approvals and agent-key limits are V2. In V1 (the Playbooks catalog) Agent Guard only returns its verdict and
    // card; the agent and its owner decide what to do, and TracePier opens no approval requests.
    if (CATALOG_MODE !== 'playbooks') agentControls = createAgentControls({ store, attestor, emit: webhooks.emit });
    if (localTestFixtures) sandbox = createSandbox();
    if (config.customerAccounts && config.privyAppId) oauth = createOAuth({ store });
    billing = createPayPerUse({
      store, gateway, rateCard, attestor, sandbox, agentControls,
      emit: webhooks.emit, onError: logInternalError,
    });
  }
  // Keep expiring earlier reports after a profile or pricing change without
  // exposing the extension or creating new tables on a non-beta database.
  const enableResearch = CATALOG_MODE === 'playbooks' && freeRuns();
  if (enableResearch) {
    const { createEventFeed } = await import('./mcp-events.mjs');
    eventFeed = createEventFeed(store, attestor);
  }
  if (enableResearch || store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gateway_mcp_tasks'").get()) {
    const { createMcpTasks } = await import('./mcp-tasks.mjs');
    const tasks = createMcpTasks({ store });
    if (enableResearch) researchTasks = tasks;
    setInterval(() => {
      try { tasks.purge(); } catch (error) { logInternalError(error); }
    }, 60_000).unref();
  }
  if (billing) {
    const purge = () => {
      try {
        if (config.resultTtlSeconds) store.purgeExpiredResults();
        purgeHistory(store);
        purgeWebhookHistory(store);
      } catch (error) {
        logInternalError(error);
      }
    };
    purge();
    setInterval(purge, 60_000).unref();
    let delivering = false;
    const deliver = async () => {
      try {
        agentControls?.expireDue();
      } catch (error) {
        logInternalError(error);
      }
      if (delivering) return;
      delivering = true;
      try {
        await webhooks.deliverDue();
      } catch (error) {
        logInternalError(error);
      } finally {
        delivering = false;
      }
    };
    setInterval(deliver, 5_000).unref();
  }
  if (billing && config.watchesEnabled) {
    watches = createWatches({
      store, billing, getToolDefinition, prepareTool, onError: logInternalError,
      emit: webhooks.emit, skip: (keyId) => workspacePause(store, keyId).paused,
    });
    for (const [task, interval] of [[watches.runDue, 20_000], [watches.deliverDue, 5_000]]) {
      let busy = false;
      setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          await task();
        } catch (error) {
          logInternalError(error);
        } finally {
          busy = false;
        }
      }, interval).unref();
    }
  }
  if (config.fundingNetwork) {
    // Mainnet money is safe to take without managed CoinGecko rights because live runs that need CoinGecko
    // then require the workspace's own key (see COINGECKO_KEY_REQUIRED in pay-per-use.mjs).
    if (config.fundingNetwork === 'mainnet-beta' && !(config.coinGeckoManaged && config.apiKey) && !providerKeys) {
      throw new Error('Mainnet top-ups require managed CoinGecko access or workspace CoinGecko keys.');
    }
    const { createSolanaTopups } = await import('./solana-topup.mjs');
    topups = createSolanaTopups({
      store, network: config.fundingNetwork, recipient: config.fundingRecipient, rpcUrl: config.fundingRpcUrl,
      onCredited: (keyId, { topup, balance }) => webhooks?.emit(keyId, 'topup.credited', {
        topupId: topup.id, amountMicros: topup.amountMicros, signature: topup.signature, network: topup.network, availableMicros: balance?.availableMicros ?? null,
      }),
    });
  }
}
const researchRoutes = new Map([
  ['/v1/workflows/token-due-diligence', runTokenDueDiligence],
  ['/v1/workflows/solana-pool-scout', runSolanaPoolScout],
  ['/v1/workflows/solana-token-profile', runSolanaTokenProfile],
  ['/v1/research', runResearch],
]);
const webDirectory = new URL('./web/', import.meta.url);
const siteHeader = await readFile(new URL('site-header.html', webDirectory), 'utf8');
const webAssets = new Map([
  ['/investigate', ['investigate.html', 'text/html']],
  ['/investigate.css', ['investigate.css', 'text/css']],
  ...['investigate.js', 'investigation-agent.js', 'investigation-sample.js'].map(file => ['/' + file, [file, 'text/javascript']]),
  ['/brand/nodex.svg', ['brand/tracepier.svg', 'image/svg+xml']],
  ['/brand/tracepier-icon.png', ['brand/tracepier-icon.png', 'image/png']],
  ['/brand/tracepier-icon.svg', ['brand/tracepier-icon.svg', 'image/svg+xml']],
  ['/brand/tracepier.svg', ['brand/tracepier.svg', 'image/svg+xml']],
  ['/brand/solana.svg', ['brand/solana.svg', 'image/svg+xml']],
  ['/brand/coingecko.png', ['brand/coingecko.png', 'image/png']],
  ['/brand/jupiter.svg', ['brand/jupiter.svg', 'image/svg+xml']],
  ['/brand/raydium.svg', ['brand/raydium.svg', 'image/svg+xml']],
  ['/', ['landing.html', 'text/html']],
  ['/console', ['index.html', 'text/html']],
  ['/tools', ['index.html', 'text/html']],
  ['/playbooks', ['index.html', 'text/html']],
  ['/agent-guide', ['agent-guide.html', 'text/html']],
  ['/agent-guide.css', ['agent-guide.css', 'text/css']],
  ['/site-nav.js', ['site-nav.js', 'text/javascript']],
  ['/rankings', ['rankings.html', 'text/html']],
  ['/rankings.js', ['rankings.js', 'text/javascript']],
  ['/rankings.css', ['rankings.css', 'text/css']],
  ['/dashboard', ['dashboard.html', 'text/html']],
  ['/login', ['dashboard.html', 'text/html']],
  ['/dashboard.css', ['dashboard.css', 'text/css']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript']],
  ['/guardrails.js', ['guardrails.js', 'text/javascript']],
  ['/agents.js', ['agents.js', 'text/javascript']],
  ['/agent-setup.js', ['agent-setup.js', 'text/javascript']],
  ['/receipt-card.js', ['receipt-card.js', 'text/javascript']],
  ['/landing-run.json', ['landing-run.json', 'application/json']],
  ['/agent-setup.css', ['agent-setup.css', 'text/css']],
  ['/tool-catalog.js', ['tool-catalog.js', 'text/javascript']],
  ['/tool-catalog.css', ['tool-catalog.css', 'text/css']],
  ['/SKILL.md', ['SKILL.md', 'text/plain']],
  ['/PLAYBOOK-CARDS.md', ['PLAYBOOK-CARDS.md', 'text/plain']],
  ['/.well-known/skills/tracepier/SKILL.md', ['SKILL.md', 'text/plain']],
  ['/.well-known/skills/nodex/SKILL.md', ['SKILL.md', 'text/plain']],
  ['/changelog', ['CHANGELOG.md', 'text/plain']],
  ['/changelog.md', ['CHANGELOG.md', 'text/plain']],
  ['/design.css', ['design.css', 'text/css']],
  ['/landing.css', ['landing.css', 'text/css']],
  ['/landing.js', ['landing.js', 'text/javascript']],
  ['/landing-nav.js', ['landing-nav.js', 'text/javascript']],
  ['/fonts/instrument-sans.woff2', ['fonts/instrument-sans.woff2', 'font/woff2']],
  ['/fonts/geist-mono.woff2', ['fonts/geist-mono.woff2', 'font/woff2']],
  ['/console.css', ['console.css', 'text/css']],
  ['/console.js', ['console.js', 'text/javascript']],
]);
// The landing hero video and its poster. They are served with byte ranges, which Safari needs before it
// plays a video. The file names carry a date, so a new cut gets a new name and browsers may cache them for a year.
const mediaAssets = new Map([
  ['/media/hero-2026-12-10.mp4', ['media/hero-2026-12-10.mp4', 'video/mp4']],
  ['/media/hero-2026-12-10.jpg', ['media/hero-2026-12-10.jpg', 'image/jpeg']],
  ['/media/hero-2026-12-11.mp4', ['media/hero-2026-12-11.mp4', 'video/mp4']],
  ['/media/hero-2026-12-11.jpg', ['media/hero-2026-12-11.jpg', 'image/jpeg']],
]);

async function sendMedia(request, response, file, type) {
  const path = new URL(file, webDirectory);
  const { size } = await stat(path);
  const headers = {
    'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin',
  };
  // One range (bytes=a-b, bytes=a-, or bytes=-n). Anything else is ignored and the whole file is sent.
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
  let start = 0;
  let end = size - 1;
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
    } else {
      start = Math.max(0, size - Number(range[2]));
    }
    if (start > end || start >= size || (!range[1] && Number(range[2]) === 0)) {
      response.writeHead(416, { ...headers, 'content-range': `bytes */${size}` });
      response.end();
      return;
    }
  }
  const partial = start !== 0 || end !== size - 1;
  response.writeHead(partial ? 206 : 200, {
    ...headers, 'content-length': end - start + 1, ...(partial && { 'content-range': `bytes ${start}-${end}/${size}` }),
  });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  createReadStream(path, { start, end }).on('error', () => response.destroy()).pipe(response);
}

function renderPage(buffer, path, searchParams) {
  const activePage = path === '/console' && searchParams.has('tool')
    ? (searchParams.get('tool').startsWith('pb.') ? '/playbooks' : '/tools') : path;
  const header = siteHeader.replace('<!-- docs-link -->', config.docsUrl
    ? '<a href="/docs">Docs</a>'
    : '<span class="site-nav-pending" aria-disabled="true" title="Documentation coming soon">Docs</span>');
  const markedHeader = ['/tools', '/playbooks', '/rankings', '/agent-guide'].includes(activePage)
    ? header.replace(`href="${activePage}"`, `href="${activePage}" aria-current="page"`)
    : header;
  return buffer.toString('utf8')
    .replace('<!-- site-header -->', markedHeader)
    .replace('<!-- research-groups -->', () => path === '/' ? researchGroups(getToolDefinition) : '')
    .replaceAll('{{tool-count}}', String(catalogCounts().tools))
    .replaceAll('{{playbook-count}}', String(catalogCounts().playbooks))
    .replaceAll('{{skill-count}}', String(catalogCounts().tools + catalogCounts().playbooks))
    .replaceAll('{{coingecko-key-copy}}', coinGeckoKeyCopy())
    .replaceAll('{{price-from}}', landingPrice(lowestToolPrice()) ?? 'Per run')
    .replace(/\{\{(pricing-[a-z]+|price-(?:lead|unit|stat|stat-label))\}\}/g, (_, key) => pricingCopy()[key])
    .replace(/\{\{price:([\w.]+)\}\}/g, (_, toolId) => landingPrice(billing?.pricing(toolId)?.maxCostMicros) ?? 'Quoted')
    .replace('{{landing-start-copy}}', freeRuns()
      ? 'Live Playbook runs are free during the beta. You don’t need a wallet or any crypto to try it.'
      : config.signupCreditMicros === 1_000_000
        ? 'New accounts get $1 in credit. Create a key and ask your first question in minutes.'
        : 'Create a TracePier key and connect your assistant to ask your first question.')
    .replace('{{workspace-title}}', path === '/login' ? 'Sign in' : 'Dashboard');
}

// Says whose CoinGecko key live runs use, so the page matches how this server is configured.
function coinGeckoKeyCopy() {
  if (providerKeys && !providerAccess.coingecko.enabled) {
    return 'Live runs that read CoinGecko use your own CoinGecko API key, which you add in the dashboard. TracePier never resells CoinGecko data.';
  }
  if (providerKeys) return 'Live runs read CoinGecko with TracePier’s own CoinGecko access, so you do not need a CoinGecko key.';
  return 'Live runs read CoinGecko with the key configured on this server.';
}

const landingMoney = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 3 });
function landingPrice(micros) {
  if (micros === 0) return 'Free';
  return Number.isFinite(micros) && micros > 0 ? landingMoney.format(micros / 1_000_000) : null;
}

// Landing page pricing words, so the page matches the rate card in use.
function pricingCopy() {
  if (freeRuns()) {
    return {
      'pricing-label': 'Beta', 'pricing-heading': 'Free during the beta.',
      'pricing-copy': 'Live Playbook runs cost $0 while TracePier is in beta. Every run is still quoted first and signed after.',
      'price-lead': 'every run', 'price-unit': 'during the beta', 'price-stat-label': 'Price per run', 'price-stat': 'Free',
      'pricing-note': 'Live Playbook runs cost $0 during the beta and count toward your workspace’s monthly provider-call allowance.',
    };
  }
  return {
    'pricing-label': 'Prepaid USD', 'pricing-heading': 'Pay per run. Never per month.',
    'pricing-copy': 'See the exact price before anything runs. Your prepaid balance pays for TracePier’s work, not for resold data.',
    'price-lead': 'from', 'price-unit': 'per Playbook run', 'price-stat-label': 'Monthly fee', 'price-stat': '$0',
    'pricing-note': 'Every run starts with a quote that shows its price. Runs are paid from your prepaid USD balance, which you top up with USDC on Solana. You can also set a daily and a per-run budget for what your workspace spends on runs.',
  };
}

// True when every listed entry is priced at $0. The Wallet offers optional credit, and Budgets are hidden.
function freeRuns() {
  if (!billing) return false;
  const listed = OFFERED_TOOLS.filter((tool) => !tool.supersededBy);
  return listed.length > 0 && listed.every((tool) => billing.pricing(tool.id)?.maxCostMicros === 0);
}

// The cheapest listed skill, for the landing page's "from" price. Null when billing is off.
function lowestToolPrice() {
  const prices = OFFERED_TOOLS
    .filter((tool) => !tool.supersededBy)
    .map((tool) => billing?.pricing(tool.id)?.maxCostMicros)
    .filter((micros) => Number.isFinite(micros) && micros >= 0);
  return prices.length ? Math.min(...prices) : null;
}

// Counts cover what TracePier offers. Superseded tools still run but are hidden from catalog views, and raw
// source tools are not offered at all.
function catalogCounts() {
  return {
    tools: OFFERED_TOOLS.filter((tool) => tool.kind === 'tool' && !tool.supersededBy).length,
    playbooks: OFFERED_TOOLS.filter((tool) => tool.kind === 'playbook').length,
    superseded: OFFERED_TOOLS.filter((tool) => tool.supersededBy).length,
  };
}

function requestClient(request, response) {
  if (!gateway) return client;
  if (billing) throw new AppError('Create a quote and run it through /v1/runs.', { code: 'QUOTE_REQUIRED', status: 409 });
  const run = gateway.startRun(requestAuthorization(request));
  response.setHeader('x-tracepier-run-id', run.id);
  response.setHeader('x-cryptonode-run-id', run.id);
  return run.client;
}

function customerOrigin(request) {
  if (config.publicOrigin) return config.publicOrigin;
  const bound = server.address();
  if (!bound || typeof bound === 'string' || !['127.0.0.1', '::1'].includes(bound.address)) return '';
  if (!['127.0.0.1', 'localhost', '[::1]'].some((host) => request.headers.host === `${host}:${bound.port}`)) return '';
  return `http://${request.headers.host}`;
}

function requireDashboardRequest(request) {
  const expected = customerOrigin(request);
  const { origin, 'sec-fetch-site': fetchSite, 'x-tracepier-client': clientType = request.headers['x-cryptonode-client'] } = request.headers;
  if (!expected || clientType !== 'dashboard' || (origin && origin !== expected) || (fetchSite && fetchSite !== 'same-origin')) {
    throw new AppError('This request must come from the TracePier dashboard origin.', { code: 'DASHBOARD_ORIGIN_REQUIRED', status: 403 });
  }
  return expected;
}

function requestAuthorization(request) {
  if (request.headers.authorization !== undefined) return request.headers.authorization;
  if (!customerOrigin(request) || !registeredBrowserCustomer(request)) return undefined;
  const session = customerAccount?.authorizationFor(request.headers.cookie);
  if (session && request.method !== 'GET') requireDashboardRequest(request);
  if (session) requireCustomerMatch(request, session);
  return session;
}

function registeredBrowserCustomer(request) {
  if (!config.privyAppId) return null;
  const customer = customerAccount?.session(request.headers.cookie);
  return customer?.authProvider === 'privy' ? customer : null;
}

function requireCustomerMatch(request, session) {
  const expected = request.headers['x-tracepier-account'] ?? request.headers['x-cryptonode-account'];
  if (expected === undefined && request.method !== 'GET') {
    throw new AppError('Connect the account before making a dashboard change.', { code: 'DASHBOARD_ACCOUNT_REQUIRED', status: 403 });
  }
  if (expected !== undefined && gateway.authenticate(session).id !== expected) {
    throw new AppError('The connected account changed. Reconnect to continue.', { code: 'DASHBOARD_ACCOUNT_CHANGED', status: 409 });
  }
}

function requireAccountSession(request) {
  requireDashboardRequest(request);
  const customer = registeredBrowserCustomer(request);
  if (!customer) {
    throw new AppError('Sign in to your TracePier account first.', { code: 'ACCOUNT_SESSION_REQUIRED', status: 401 });
  }
  requireCustomerMatch(request, customerAccount.authorizationFor(request.headers.cookie));
  return customer;
}

function authenticationClientAddress(request) {
  const address = request.socket.remoteAddress;
  if (config.trustedProxyIp && address === config.trustedProxyIp) {
    const forwarded = request.headers[config.trustedProxyClientIpHeader];
    if (typeof forwarded !== 'string' || !isIP(forwarded)) {
      throw new AppError('The trusted proxy must supply a valid client address.', { code: 'CLIENT_ADDRESS_REQUIRED', status: 400 });
    }
    return forwarded;
  }
  return address;
}

function fundingAuthorization(request, { creating = false } = {}) {
  const authorization = requestAuthorization(request);
  const { id } = customerStore.authenticate(authorization);
  if (customerStore.isRegisteredAccount(id)) {
    if (request.headers.authorization !== undefined) {
      throw new AppError('Sign in to your account to manage top-ups.', { code: 'ACCOUNT_SESSION_REQUIRED', status: 401 });
    }
    requireAccountSession(request);
    if (creating) customerStore.requireIntegrationKey(id);
  }
  return authorization;
}

function setSessionCookie(response, origin, token = '') {
  const maxAge = token ? CUSTOMER_SESSION_MAX_AGE : 0;
  const cookie = `${CUSTOMER_SESSION_COOKIE}=${token}; Path=/v1; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${origin.startsWith('https:') ? '; Secure' : ''}`;
  response.setHeader('Set-Cookie', token ? cookie : [cookie, cookie.replace(CUSTOMER_SESSION_COOKIE, 'cryptonode_session')]);
}

function describeProvider(tool) {
  tool = { ...tool, category: catalogCategory(tool.id ?? tool.toolId) };
  if (CATALOG_MODE === 'playbooks' && tool.kind === 'playbook') tool.desk = deskFor(tool.id ?? tool.toolId);
  const providers = tool.sourceProviders ?? [tool.provider];
  // With workspace keys, CoinGecko is ready for any workspace that adds its own key, and the entry says so.
  const ownCoinGecko = Boolean(providerKeys) && providers.includes('coingecko') && !providerAccess.coingecko.enabled;
  if (ownCoinGecko) tool.requiresWorkspaceKey = ['coingecko'];
  const isReady = (id) => (providerAccess[id]?.enabled && providerAccess[id].configured) || (id === 'coingecko' && ownCoinGecko);
  const ready = providers.filter(isReady).length;
  const baseAccess = ready === providers.length ? 'available' : ready > 0 ? 'partial' : 'unavailable';
  const serviceMissing = tool.requiredCapability && !(gateway ? gateway.capabilities[tool.requiredCapability] : client[tool.requiredCapability]);
  const requiredMissing = tool.requiredSourceProviders?.some((id) => !isReady(id));
  const access = serviceMissing || requiredMissing ? 'unavailable' : baseAccess;
  if (!billing) return { ...tool, access: config.privyAppId ? 'unavailable' : access };
  const pricing = billing.pricing(tool.id ?? tool.toolId);
  const canRun = pricing && (access === 'available' || (access === 'partial' && tool.sourceSelection));
  return { ...tool, access: canRun ? access : 'unavailable', pricing };
}

function reportStatus(report) {
  if (report.status !== 'failed') return 200;
  const coverage = report.coverage ?? report.evidence ?? report.data?.coverage;
  if (gateway && coverage?.length) {
    if (coverage.some((source) => source.error === 'GATEWAY_QUOTA_EXCEEDED')) return 429;
    if (coverage.every((source) => source.error === 'MANAGED_PROVIDER_DISABLED')) return 403;
    if (coverage.every((source) => ['MANAGED_PROVIDER_DISABLED', 'MANAGED_PROVIDER_UNAVAILABLE'].includes(source.error))) return 503;
  }
  return 502;
}

function sendJson(response, status, payload, origin = '') {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(origin ? { 'access-control-allow-origin': origin, 'access-control-expose-headers': 'X-TracePier-Run-Id, X-CryptoNode-Run-Id, Idempotency-Replayed, X-Request-Id', 'vary': 'Origin' } : {}),
  });
  response.end(JSON.stringify(payload));
}

function readAccountJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new AppError('Send account details as application/json.', { code: 'CONTENT_TYPE_REQUIRED', status: 415 });
  }
  return readJson(request, 4_096);
}

async function readJson(request, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new AppError('Request body is too large.', { code: 'BODY_TOO_LARGE', status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError('Request body must be valid JSON.', { code: 'INVALID_JSON', status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('Request body must be a JSON object.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return body;
}

function keyRequired() {
  throw new AppError('This tool needs a TracePier API key. Send Authorization: Bearer cnk_... (create one in the dashboard).', { code: 'INVALID_GATEWAY_KEY', status: 401 });
}

// Who did something, for the audit trail: an API key by its label, or the signed-in dashboard account.
function actorFor(request, credential) {
  if (credential?.integrationKeyId) return `key:${credential.label ?? credential.integrationKeyId}`;
  if (credential?.kind === 'secret') return `key:${credential.name}`;
  const customer = registeredBrowserCustomer(request);
  return customer ? `dashboard:${customer.email ?? customer.name ?? customer.id}` : 'dashboard';
}

function authorizeRequest(request, scope) {
  return customerStore.authorize(requestAuthorization(request), scope);
}

function describeKeyTypes() {
  const modes = localTestFixtures ? KEY_MODES : ['live'];
  return {
    kinds: KEY_KINDS, modes,
    scopes: ALL_SCOPES.map((scope) => ({ scope, description: SCOPES[scope] })),
    grantable: Object.fromEntries(KEY_KINDS.flatMap((kind) => modes.map((mode) => [`${mode}:${kind}`, grantableScopes(kind, mode)]))),
  };
}

const SKILL_DESCRIPTION = (await readFile(new URL('SKILL.md', webDirectory), 'utf8')).match(/^description: (.+)$/m)?.[1] ?? 'TracePier crypto data and Agent Guard.';

function publicOriginFor(request) {
  const host = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/i.test(request.headers.host ?? '') ? request.headers.host : '127.0.0.1';
  return config.publicOrigin || `http://${host}`;
}

// OAuth errors use the RFC 6749 body ({ error, error_description }) so MCP clients can read them.
function sendOAuthError(response, error) {
  const oauthCode = error?.details?.oauthError;
  if (!oauthCode) throw error;
  if (error.details.retryAfterSeconds) response.setHeader('Retry-After', String(error.details.retryAfterSeconds));
  response.writeHead(error.status ?? 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  response.end(JSON.stringify({ error: oauthCode, error_description: error.message }));
}

async function readForm(request, maxBytes = 8 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new AppError('Request body is too large.', { code: 'BODY_TOO_LARGE', status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if ((request.headers['content-type'] ?? '').startsWith('application/json')) {
    try {
      return new URLSearchParams(Object.entries(JSON.parse(text || '{}')).map(([name, value]) => [name, String(value)]));
    } catch {
      throw new AppError('Request body must be valid JSON.', { code: 'INVALID_JSON', status: 400, details: { oauthError: 'invalid_request' } });
    }
  }
  return new URLSearchParams(text);
}

async function routeOAuth(request, response, url) {
  const publicOrigin = publicOriginFor(request);
  const metadata = oauth.metadata(publicOrigin);
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,authorization,mcp-protocol-version', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
  if (request.method === 'OPTIONS') {
    response.writeHead(204, cors);
    response.end();
    return true;
  }
  if (request.method === 'GET' && ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp/oauth'].includes(url.pathname)) {
    sendJson(response, 200, metadata.resource, '*');
    return true;
  }
  if (request.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
    sendJson(response, 200, metadata.server, '*');
    return true;
  }
  if (request.method === 'POST' && url.pathname === '/oauth/register') {
    try {
      const client = oauth.register(await readJson(request, 8 * 1024), authenticationClientAddress(request));
      response.writeHead(201, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors });
      response.end(JSON.stringify(client));
    } catch (error) {
      sendOAuthError(response, error.code === 'INVALID_JSON' ? Object.assign(error, { details: { oauthError: 'invalid_client_metadata' } }) : error);
    }
    return true;
  }
  if (request.method === 'GET' && url.pathname === '/oauth/authorize') {
    try {
      const outcome = oauth.startAuthorization(url.searchParams, authenticationClientAddress(request));
      const location = outcome.redirect ?? `/dashboard?oauth=${encodeURIComponent(outcome.requestId)}`;
      response.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      response.end();
    } catch (error) {
      if (error.code !== 'OAUTH_RATE_LIMITED') throw error;
      sendOAuthError(response, error);
    }
    return true;
  }
  if (request.method === 'POST' && url.pathname === '/oauth/token') {
    try {
      const token = oauth.exchange(await readForm(request));
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', pragma: 'no-cache', ...cors });
      response.end(JSON.stringify(token));
    } catch (error) {
      sendOAuthError(response, error);
    }
    return true;
  }
  const consent = url.pathname.match(/^\/v1\/customer\/oauth\/requests\/([^/]+)$/);
  if (consent && request.method === 'GET') {
    requireAccountSession(request);
    sendJson(response, 200, { request: oauth.describeRequest(consent[1]) });
    return true;
  }
  if (consent && request.method === 'POST') {
    requireDashboardRequest(request);
    const body = await readAccountJson(request);
    const { id } = requireAccountSession(request);
    sendJson(response, 200, oauth.decide(id, consent[1], body, { actor: actorFor(request) }));
    return true;
  }
  return false;
}

function buildLlmsTxt(publicOrigin) {
  const playbooks = TOOL_DEFINITIONS.filter((tool) => tool.kind === 'playbook' && !tool.supersededBy);
  const v1 = CATALOG_MODE === 'playbooks';
  return [
    '# TracePier',
    '',
    v1
      ? '> Playbooks for AI agents on Solana. Ask one question, get one cross-checked answer: each Playbook reads two or more live sources (CoinGecko, Solana RPC, Jupiter, Raydium), shows where they agree, grades the risk, and returns a signed receipt. Chat apps that support MCP Apps show the answer as a card. Agent Guard returns allow, review, or deny before an agent signs, sends, or swaps; TracePier only checks, and the agent and its owner decide.'
      : '> Skills that power up AI agents on Solana: research, cross-checked Playbooks, Agent Guard (allow, review, or deny before an agent signs, sends, or swaps), Playbook watches, and signed receipts. TracePier sells its own work on top of CoinGecko, Solana RPC, Jupiter, and Raydium, not raw provider data.',
    '',
    freeRuns()
      ? 'Live Playbook runs are free during the beta. Every run is still quoted first and returns a receipt signed with Ed25519.'
      : 'Every run is quoted first, billed in USD micros from a prepaid balance, and returns a receipt signed with Ed25519.',
    '',
    '## Start here',
    '',
    `- [Agent guide](${publicOrigin}/SKILL.md): connect, run a Playbook, Agent Guard, ${v1 ? '' : 'approvals, '}errors. Install with \`npx skills add ${publicOrigin}\`.`,
    `- [Playbook cards](${publicOrigin}/PLAYBOOK-CARDS.md): default result presentation for MCP Apps, inline widgets, and text clients.`,
    `- [Changelog](${publicOrigin}/changelog.md): what changed, newest first.`,
    v1
      ? `- [MCP server](${publicOrigin}/mcp): Streamable HTTP. Without a key it lists and searches the Playbooks. Send \`Authorization: Bearer <key>\` and call \`run_playbook\`.`
      : `- [MCP server](${publicOrigin}/mcp): Streamable HTTP. Without a key it lists and searches the catalog. Send \`Authorization: Bearer <key>\` to run.`,
    v1
      ? `- [Dashboard](${publicOrigin}/dashboard): keys, run history, and a preview of what V2 adds for agents.`
      : `- [Dashboard](${publicOrigin}/dashboard): keys, approvals, wallet, budgets, guardrails, webhooks.`,
    '',
    '## Catalog',
    '',
    v1
      ? `- [Playbooks](${publicOrigin}/v1/tools): JSON list with input schemas, sources, and prices.`
      : `- [Skills and Playbooks](${publicOrigin}/v1/tools): JSON catalog with schemas, sources, prices, and whether a skill needs your own CoinGecko key.`,
    `- [Playbook contract](${publicOrigin}/v1/playbooks): the shared result contract and each Playbook's guide.`,
    `- [Key types and scopes](${publicOrigin}/v1/keys/types)`,
    ...(v1 ? [] : [`- [Webhook events](${publicOrigin}/v1/webhooks/events)`]),
    `- [Signing keys](${publicOrigin}/.well-known/tracepier-attestation.json): verify receipts at POST /v1/attestations/verify${v1 ? '' : ' and approvals at POST /v1/approvals/verify'}.`,
    '',
    '## Playbook guides',
    '',
    ...playbooks.map((tool) => `- [${tool.name ?? tool.id}](${publicOrigin}/playbooks/${encodeURIComponent(tool.id)}/SKILL.md): ${String(tool.description ?? '').split('. ')[0].replace(/\.$/, '')}.`),
    '',
  ].join('\n');
}

// Keyless MCP sessions never reach billing or the ledger.
const ANONYMOUS_MCP_BILLING = Object.freeze(Object.fromEntries(['quote', 'run', 'runPlaybook', 'guard', 'getRun', 'listRuns', 'balance', 'allowance'].map((name) => [name, keyRequired])));

async function serveMcp(request, response, origin) {
  const incomingOrigin = request.headers.origin;
  const loopbackOrigin = config.host === '127.0.0.1' && incomingOrigin === `http://127.0.0.1:${server.address().port}`;
  if (incomingOrigin && !loopbackOrigin && !config.corsOrigins.includes(incomingOrigin)) {
    throw new AppError('This origin cannot connect to MCP.', { code: 'ORIGIN_NOT_ALLOWED', status: 403 });
  }
  if (request.method === 'OPTIONS') {
    response.writeHead(204, {
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}),
      'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type,authorization,mcp-protocol-version,mcp-method,mcp-name',
    });
    response.end();
    return;
  }
  const authorization = request.headers.authorization;
  response.setHeader('cache-control', 'no-store');
  // Without an Authorization header, clients and directories can initialize, list tools, and search the
  // catalog (public over REST too). Paid and account tools then return INVALID_GATEWAY_KEY. A header that
  // is present but invalid is still refused.
  const anonymous = authorization === undefined;
  if (!anonymous) {
    try {
      gateway.authenticate(authorization);
    } catch (error) {
      if (error.status === 401) response.setHeader('www-authenticate', 'Bearer');
      throw error;
    }
  }
  const headers = new Headers();
  for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name', 'mcp-session-id', 'last-event-id']) {
    if (typeof request.headers[name] === 'string') headers.set(name, request.headers[name]);
  }
  const { handleMcpHttp } = await import('./mcp-http.mjs');
  const result = await handleMcpHttp(new Request('http://localhost/mcp', {
    method: request.method,
    headers,
    ...(request.method === 'POST' && { body: JSON.stringify(await readJson(request)) }),
  }), {
    authorization,
    catalog: CATALOG_MODE,
    billing: anonymous ? ANONYMOUS_MCP_BILLING : billing,
    researchTasks,
    eventFeed,
    authorizeResearch: () => anonymous ? keyRequired() : customerStore.authorize(authorization, 'playbooks:run'),
    listTools: () => OFFERED_TOOLS.map(describeProvider),
    inspectTool: (id) => {
      const tool = getToolDefinition(id);
      return isOffered(tool) ? describeProvider(tool) : null;
    },
    discoverTools: (query, network) => {
      const discovery = discoverTools(query, network);
      return { ...discovery, results: discovery.results.map(describeProvider), playbooks: discovery.playbooks.map(describeProvider) };
    },
    diffRun: (runId) => (anonymous ? keyRequired() : diffRun(customerStore, customerStore.authorize(authorization, 'runs:read').id, runId)),
    getApproval: agentControls && ((approvalId) => {
      if (anonymous) keyRequired();
      const credential = customerStore.authorize(authorization, 'approvals:read');
      return agentControls.getApproval(credential.id, credential, approvalId);
    }),
    sandboxWorld: () => sandbox?.world ?? null,
  });
  const body = await result.text();
  response.writeHead(result.status, { ...Object.fromEntries(result.headers), ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}) });
  response.end(body);
}

function allowedOrigin(origin) {
  if (!origin) return '';
  return config.corsOrigins.includes('*') || config.corsOrigins.includes(origin) ? origin : '';
}

async function route(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const origin = allowedOrigin(request.headers.origin);
  const legacyHost = config.previousPublicHosts.has(request.headers.host?.toLowerCase());
  if (legacyHost && ['GET', 'HEAD'].includes(request.method)
      && (webAssets.get(url.pathname)?.[1] === 'text/html' || url.pathname.startsWith('/docs/')
          || ['/docs', '/SKILL.md', '/changelog'].includes(url.pathname))) {
    const destination = new URL(config.publicOrigin);
    destination.pathname = url.pathname;
    destination.search = url.search;
    for (const key of destination.searchParams.keys()) {
      if (key.startsWith('privy_oauth_')) destination.search = '';
    }
    response.writeHead(308, { location: destination.href, 'cache-control': 'no-store' });
    response.end();
    return;
  }
  // Agent-readable entry points: /llms.txt and the well-known skill index (`npx skills add <origin>`).
  if (request.method === 'GET' && ['/llms.txt', '/.well-known/skills/index.json'].includes(url.pathname)) {
    const host = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/i.test(request.headers.host ?? '') ? request.headers.host : '127.0.0.1';
    const publicOrigin = config.publicOrigin || `http://${host}`;
    if (url.pathname === '/llms.txt') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      response.end(buildLlmsTxt(publicOrigin));
    } else {
      sendJson(response, 200, { skills: [{ name: 'tracepier', description: SKILL_DESCRIPTION, files: ['SKILL.md'] }] }, '*');
    }
    return;
  }
  if (config.docsUrl && request.method === 'GET' && url.pathname === '/docs') {
    response.writeHead(302, { location: config.docsUrl, 'cache-control': 'no-store' });
    response.end();
    return;
  }
  if (billing && url.pathname === '/mcp') {
    await serveMcp(request, response, origin);
    return;
  }
  // The same MCP server, but sign-in is required: a client without a key gets 401 and starts OAuth.
  if (oauth && url.pathname === '/mcp/oauth') {
    if (request.method !== 'OPTIONS' && request.headers.authorization === undefined) {
      response.writeHead(401, {
        'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*',
        'access-control-expose-headers': 'WWW-Authenticate',
        'www-authenticate': `Bearer resource_metadata="${publicOriginFor(request)}/.well-known/oauth-protected-resource/mcp/oauth"`,
      });
      response.end(JSON.stringify({ error: { code: 'INVALID_GATEWAY_KEY', message: 'Sign in to connect: this MCP URL uses OAuth. Use /mcp with a TracePier API key instead.' } }));
      return;
    }
    await serveMcp(request, response, origin);
    return;
  }
  if (oauth && (url.pathname.startsWith('/.well-known/oauth-') || url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/v1/customer/oauth/'))) {
    if (await routeOAuth(request, response, url)) return;
  }
  if (privyBrowserModule && request.method === 'GET' && url.pathname === '/privy-sign-in.js') {
    const body = await privyBrowserModule();
    response.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin',
    });
    response.end(body);
    return;
  }
  // The dashboard supplies an authorized result to this static, isolated card frame.
  if (request.method === 'GET' && url.pathname === '/run-card/frame') {
    const { RUN_CARD_HTML } = await import('./mcp-apps.mjs');
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache',
      'content-security-policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    });
    response.end(RUN_CARD_HTML);
    return;
  }
  const media = ['GET', 'HEAD'].includes(request.method) && mediaAssets.get(url.pathname);
  if (media) {
    await sendMedia(request, response, ...media);
    return;
  }
  // V1 lists Playbooks only: the data-tool shelf and the research console open the Playbooks page instead.
  if (CATALOG_MODE === 'playbooks' && request.method === 'GET'
      && (url.pathname === '/tools' || url.pathname === '/rankings' || (url.pathname === '/console' && !url.searchParams.get('tool')?.startsWith('pb.')))) {
    const tool = url.searchParams.get('tool');
    response.writeHead(302, { location: tool?.startsWith('pb.') ? `/playbooks?${new URLSearchParams({ tool })}` : '/playbooks', 'cache-control': 'no-store' });
    response.end();
    return;
  }
  const asset = request.method === 'GET' && webAssets.get(url.pathname);
  if (asset) {
    const [file, type] = asset;
    const contents = await readFile(new URL(file, webDirectory));
    const body = type === 'text/html' ? renderPage(contents, url.pathname, url.searchParams)
      : file === 'SKILL.md' ? contents.toString('utf8').replace('<!-- agent-controls -->', agentControls
        ? '### Agent-key limits and approvals\n\nUse `get_allowance` to read the key’s limits. If Guard returns an approval request, wait for the owner to decide in the dashboard. Call `get_approval` with its ID and proceed only when the matching request is approved.'
        : 'TracePier returns the check. Ask your user before proceeding on a review.')
      : contents;
    const served = file === 'SKILL.md' || file === 'PLAYBOOK-CARDS.md'
      ? body.toString('utf8').replace(/<!-- beta-desks -->([\s\S]*?)<!-- end-beta-desks -->/g, CATALOG_MODE === 'playbooks' ? '$1' : '')
      : body;
    const workspacePage = file === 'dashboard.html';
    // The dashboard and the landing page both show the real run card in a sandboxed frame.
    const showsRunCard = workspacePage || file === 'landing.html';
    const images = workspacePage ? " img-src 'self' blob:;" : " img-src 'self';";
    const privyConnect = workspacePage && config.privyAppId ? ' https://auth.privy.io' : '';
    response.writeHead(200, {
      'content-type': type.startsWith('text/') ? `${type}; charset=utf-8` : type,
      'cache-control': workspacePage ? 'no-store' : 'no-cache',
      ...(workspacePage && { 'referrer-policy': 'no-referrer' }),
      'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'${privyConnect};${images} media-src 'self';${showsRunCard ? " frame-src 'self';" : ''} base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      'x-content-type-options': 'nosniff',
    });
    response.end(served);
    return;
  }

  if (request.method === 'OPTIONS') {
    response.writeHead(204, {
      'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'access-control-allow-headers': 'content-type,authorization,idempotency-key,x-request-id',
      'access-control-max-age': '600',
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}),
    });
    response.end();
    return;
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    sendJson(response, 200, {
      ok: true,
      service: 'tracepier',
      version: packageInfo.version,
      coingeckoConfigured: Boolean(config.apiKey),
      mode: gateway ? 'managed' : 'local',
      billing: billing ? 'prepaid' : null,
      features: { policies: Boolean(billing), attestations: Boolean(attestor), history: Boolean(billing), watches: Boolean(watches), providerKeys: Boolean(providerKeys), coinGeckoManaged: Boolean(providerAccess.coingecko.enabled && providerAccess.coingecko.configured), catalog: CATALOG_MODE, freeRuns: freeRuns() },
      customerAccess: {
        accounts: config.customerAccounts,
        selfServe: false,
        topups: topups?.settings ?? null,
        ...(config.signupCreditMicros && { signupCreditMicros: config.signupCreditMicros }),
        sessions: Boolean(config.privyAppId && customerAccount && customerOrigin(request)),
        ...(config.privyAppId && { privy: { appId: config.privyAppId, clientId: config.privyClientId || undefined } }),
      },
      providers: Object.fromEntries(Object.entries(providerAccess).map(([id, provider]) => [id, provider.enabled && provider.configured])),
      timestamp: new Date().toISOString(),
    }, origin);
    return;
  }

  if (attestor && request.method === 'GET' && ['/.well-known/tracepier-attestation.json', '/.well-known/nodex-attestation.json', '/v1/attestations/keys'].includes(url.pathname)) {
    sendJson(response, 200, attestor.publicKeys(), origin);
    return;
  }

  if (attestor && request.method === 'POST' && url.pathname === '/v1/attestations/verify') {
    const body = await readJson(request, 1_100_000);
    sendJson(response, 200, verifyAttestation(body.attestation, attestor.publicKeys().keys, Object.hasOwn(body, 'result') ? body.result : undefined), origin);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/keys/types') {
    sendJson(response, 200, describeKeyTypes(), origin);
    return;
  }

  if (webhooks && request.method === 'GET' && url.pathname === '/v1/webhooks/events') {
    sendJson(response, 200, { events: webhooks.events() }, origin);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/sandbox') {
    if (sandbox) sendJson(response, 200, sandbox.world, origin);
    else sendJson(response, 410, { error: { code: 'TEST_KEYS_DISABLED', message: 'Create a live TracePier API key in your dashboard.' } }, origin);
    return;
  }

  if (attestor && request.method === 'POST' && url.pathname === '/v1/approvals/verify') {
    const body = await readJson(request, 64 * 1024);
    sendJson(response, 200, verifyAttestation(body.attestation, attestor.publicKeys().keys, undefined, { domain: APPROVAL_DOMAIN }), origin);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/tools') {
    const kind = url.searchParams.get('kind');
    if (kind !== null && !['tool', 'playbook'].includes(kind)) {
      throw new AppError('kind must be tool or playbook.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const tools = OFFERED_TOOLS.filter((tool) => kind === null || tool.kind === kind);
    sendJson(response, 200, {
      categories: CATALOG_CATEGORIES,
      ...(CATALOG_MODE === 'playbooks' && { desks: DESKS.map(({id,name}) => ({id,name})) }),
      counts: catalogCounts(),
      tools: tools.map(describeProvider),
    }, origin);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/playbooks') {
    sendJson(response, 200, {
      contract: PLAYBOOK_CONTRACT,
      playbooks: TOOL_DEFINITIONS.filter((tool) => tool.kind === 'playbook').map((tool) => ({
        ...describeProvider(tool), skillUrl: `/playbooks/${encodeURIComponent(tool.id)}/SKILL.md`,
      })),
    }, origin);
    return;
  }

  const playbookSkill = request.method === 'GET' && url.pathname.match(/^\/playbooks\/([a-z0-9._-]{1,64})\/SKILL\.md$/);
  if (playbookSkill) {
    const playbook = getToolDefinition(playbookSkill[1]);
    if (!playbook || playbook.kind !== 'playbook') throw new AppError('Unknown Playbook.', { code: 'UNKNOWN_TOOL', status: 404 });
    const pricing = billing?.pricing(playbook.id);
    const host = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/i.test(request.headers.host ?? '') ? request.headers.host : '127.0.0.1';
    const body = buildPlaybookSkill(playbook, { origin: config.publicOrigin || `http://${host}`, priceMicros: pricing?.maxCostMicros, agentControls: Boolean(agentControls) });
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    response.end(body);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/rankings') {
    const requested = url.searchParams.get('days') ?? '7';
    if (!['7', '30'].includes(requested)) throw new AppError('Rankings days must be 7 or 30.', { code: 'INVALID_ARGUMENT', status: 400 });
    sendJson(response, 200, usageRankings({ days: Number(requested), now: new Date(), readUsage: gateway?.rankingUsage }), origin);
    return;
  }

  const toolPath = request.method === 'GET' && url.pathname.match(/^\/v1\/tools\/([^/]+)$/);
  if (toolPath) {
    let toolId;
    try {
      toolId = decodeURIComponent(toolPath[1]);
    } catch {
      throw new AppError('Tool ID must be valid URL-encoded text.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const tool = getToolDefinition(toolId);
    if (!tool) throw new AppError(`Unknown tool: ${toolId}.`, { code: 'UNKNOWN_TOOL', status: 404 });
    if (!isOffered(tool)) throw notOfferedError(tool);
    sendJson(response, 200, { tool: describeProvider(tool) }, origin);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/workflows') {
    sendJson(response, 200, { workflows: WORKFLOW_DEFINITIONS }, origin);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/usage' && gateway) {
    if (customerStore) authorizeRequest(request, 'runs:read');
    sendJson(response, 200, gateway.usage(requestAuthorization(request)), origin);
    return;
  }

  if (url.pathname === '/v1/customer/privy/session' && request.method === 'POST') {
    const trustedOrigin = requireDashboardRequest(request);
    if (!config.privyAppId || !customerAccount) {
      throw new AppError('Privy sign-in is unavailable on this gateway.', { code: 'PRIVY_NOT_CONFIGURED', status: 503 });
    }
    const { token, session } = await customerAccount.signInWithPrivy(
      await readAccountJson(request), authenticationClientAddress(request), request.headers.cookie,
    );
    setSessionCookie(response, trustedOrigin, token);
    sendJson(response, 200, { customer: session });
    return;
  }

  if (url.pathname === '/v1/customer/session') {
    if (request.method === 'GET') {
      const customer = customerOrigin(request) ? registeredBrowserCustomer(request) : null;
      sendJson(response, 200, { customer });
      return;
    }
    if (request.method === 'POST') {
      response.setHeader('Allow', 'GET, DELETE');
      sendJson(response, 405, { error: { code: 'PRIVY_SIGN_IN_REQUIRED', message: 'Sign in with Privy to open your dashboard.' } });
      return;
    }
    if (customerAccount && request.method === 'DELETE') {
      const trustedOrigin = requireDashboardRequest(request);
      const session = registeredBrowserCustomer(request) && customerAccount.authorizationFor(request.headers.cookie);
      if (session) requireCustomerMatch(request, session);
      customerAccount.signOut(request.headers.cookie);
      setSessionCookie(response, trustedOrigin);
      sendJson(response, 200, { customer: null });
      return;
    }
  }

  if (config.customerAccounts && url.pathname === '/v1/customer/keys') {
    if (request.method === 'GET') {
      sendJson(response, 200, { keys: customerStore.listIntegrationKeys(requireAccountSession(request).id) });
      return;
    }
    if (request.method === 'POST') {
      requireDashboardRequest(request);
      const body = await readAccountJson(request);
      const { id } = requireAccountSession(request);
      const fields = ['name', 'expiresInDays', 'kind', 'mode', 'scopes', 'dailyActionLimitMicros', 'approvalAboveMicros'];
      if (Object.keys(body).some((field) => !fields.includes(field))) {
        throw new AppError(`Configure an API key with ${fields.join(', ')}.`, { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const key = customerStore.createIntegrationKey(id, {
        label: body.name, expiresInDays: body.expiresInDays, kind: body.kind, mode: body.mode, scopes: body.scopes,
        dailyActionLimitMicros: body.dailyActionLimitMicros, approvalAboveMicros: body.approvalAboveMicros,
      });
      recordAudit(customerStore, id, { actor: actorFor(request), action: 'key.created', target: key.id, details: { label: key.label, kind: key.kind, mode: key.mode, scopes: key.scopes } });
      sendJson(response, 201, { key });
      return;
    }
  }

  const customerKeyPath = url.pathname.match(/^\/v1\/customer\/keys\/([^/]+)$/);
  if (config.customerAccounts && customerKeyPath && request.method === 'DELETE') {
    const { id } = requireAccountSession(request);
    if (!customerStore.revokeIntegrationKey(id, customerKeyPath[1])) {
      throw new AppError('API key not found.', { code: 'INTEGRATION_KEY_NOT_FOUND', status: 404 });
    }
    recordAudit(customerStore, id, { actor: actorFor(request), action: 'key.revoked', target: customerKeyPath[1] });
    sendJson(response, 200, { revoked: true });
    return;
  }
  if (config.customerAccounts && customerKeyPath && request.method === 'PUT') {
    requireDashboardRequest(request);
    const body = await readAccountJson(request);
    const { id } = requireAccountSession(request);
    const key = customerStore.updateIntegrationKey(id, customerKeyPath[1], body);
    recordAudit(customerStore, id, { actor: actorFor(request), action: 'key.updated', target: key.id, details: body });
    sendJson(response, 200, { key });
    return;
  }

  // The kill switch. Only the signed-in account can pause or resume every key at once.
  if (config.customerAccounts && url.pathname === '/v1/customer/workspace' && request.method === 'GET') {
    const { id } = requireAccountSession(request);
    sendJson(response, 200, { workspace: workspacePause(customerStore, id) });
    return;
  }
  const workspaceAction = request.method === 'POST' && url.pathname.match(/^\/v1\/customer\/workspace\/(pause|resume)$/);
  if (config.customerAccounts && workspaceAction) {
    requireDashboardRequest(request);
    const body = await readAccountJson(request);
    const { id } = requireAccountSession(request);
    const actor = actorFor(request);
    const result = workspaceAction[1] === 'pause'
      ? pauseWorkspace(customerStore, id, { reason: body.reason, actor })
      : resumeWorkspace(customerStore, id, { actor });
    if (result.changed) webhooks?.emit(id, `workspace.${workspaceAction[1] === 'pause' ? 'paused' : 'resumed'}`, { ...result, changed: undefined, actor });
    sendJson(response, 200, { workspace: workspacePause(customerStore, id), changed: result.changed });
    return;
  }

  if (config.customerAccounts && request.method === 'GET' && url.pathname === '/v1/customer/attention') {
    const { id } = requireAccountSession(request);
    sendJson(response, 200, workspaceAttention({ store: customerStore, keyId: id, agentControls, webhooks }));
    return;
  }

  if (config.customerAccounts && request.method === 'GET' && url.pathname === '/v1/customer/audit') {
    const { id } = requireAccountSession(request);
    sendJson(response, 200, { events: listAudit(customerStore, id, { limit: Number(url.searchParams.get('limit') ?? 50) }) });
    return;
  }

  if (config.customerAccounts && agentControls && request.method === 'GET' && url.pathname === '/v1/customer/agent-actions') {
    const { id } = requireAccountSession(request);
    sendJson(response, 200, { actions: agentControls.recentActions(id, { limit: Number(url.searchParams.get('limit') ?? 20) }) });
    return;
  }

  if (config.customerAccounts && url.pathname === '/v1/customer/budgets' && ['GET', 'PUT'].includes(request.method)) {
    requireDashboardRequest(request);
    const body = request.method === 'PUT' ? await readAccountJson(request) : null;
    const { id } = requireAccountSession(request);
    const budgets = body
      ? setCustomerBudgets(customerStore, id, body)
      : getCustomerBudgets(customerStore, id);
    sendJson(response, 200, budgets);
    return;
  }

  // Bring your own CoinGecko key. Only the signed-in account can add, see, or remove it, and the key itself
  // never comes back: responses show the plan and a masked form.
  if (config.customerAccounts && providerKeys && url.pathname === '/v1/customer/provider-keys' && request.method === 'GET') {
    const { id } = requireAccountSession(request);
    const managed = Boolean(providerAccess.coingecko.enabled && providerAccess.coingecko.configured);
    sendJson(response, 200, { keys: providerKeys.list(id), managed: { coingecko: managed } });
    return;
  }
  const providerKeyPath = url.pathname.match(/^\/v1\/customer\/provider-keys\/([a-z]{1,32})$/);
  if (config.customerAccounts && providerKeys && providerKeyPath && ['PUT', 'DELETE'].includes(request.method)) {
    requireDashboardRequest(request);
    const body = request.method === 'PUT' ? await readAccountJson(request) : null;
    const { id } = requireAccountSession(request);
    const actor = actorFor(request);
    if (body) sendJson(response, 200, { key: await providerKeys.set(id, providerKeyPath[1], body.apiKey, { actor }) });
    else sendJson(response, 200, providerKeys.remove(id, providerKeyPath[1], { actor }));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/v1/customer/overview' && customerAccount) {
    const days = url.searchParams.get('days') ?? '7';
    if (!['7', '30'].includes(days)) throw new AppError('Overview days must be 7 or 30.', { code: 'INVALID_ARGUMENT', status: 400 });
    if (config.customerAccounts) requireAccountSession(request);
    const authorization = config.customerAccounts
      ? customerAccount.authorizationFor(request.headers.cookie)
      : requestAuthorization(request);
    sendJson(response, 200, customerAccount.dashboard(authorization, { days: Number(days) }));
    return;
  }

  if (billing) {
    const authorization = () => requestAuthorization(request);
    if (topups && url.pathname === '/v1/topups') {
      if (request.method === 'GET') {
        sendJson(response, 200, { topups: topups.list(fundingAuthorization(request)) }, origin);
        return;
      }
      if (request.method === 'POST') {
        sendJson(response, 201, { topup: await topups.create(fundingAuthorization(request, { creating: true }), await readJson(request, 4_096)) }, origin);
        return;
      }
    }
    const topupQrPath = request.method === 'GET' && url.pathname.match(/^\/v1\/topups\/([^/]+)\/qr$/);
    if (topups && topupQrPath) {
      const png = await topups.qr(fundingAuthorization(request), topupQrPath[1]);
      response.writeHead(200, {
        'content-type': 'image/png', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin',
      });
      response.end(png);
      return;
    }
    const topupCheckPath = request.method === 'POST' && url.pathname.match(/^\/v1\/topups\/([^/]+)\/check$/);
    if (topups && topupCheckPath) {
      sendJson(response, 200, await topups.check(fundingAuthorization(request), topupCheckPath[1]), origin);
      return;
    }
    const topupPath = request.method === 'POST' && url.pathname.match(/^\/v1\/topups\/([^/]+)\/confirm$/);
    if (topups && topupPath) {
      sendJson(response, 200, await topups.confirm(fundingAuthorization(request), topupPath[1], await readJson(request, 4_096)), origin);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/balance') {
      sendJson(response, 200, billing.balance(authorization()), origin);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/runs') {
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
      sendJson(response, 200, { runs: billing.listRuns(authorization(), limit) }, origin);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/quotes') {
      const quote = billing.quote(authorization(), await readJson(request));
      sendJson(response, 201, { quote }, origin);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/runs') {
      const result = await billing.run(authorization(), request.headers['idempotency-key'], await readJson(request));
      response.setHeader('x-tracepier-run-id', result.run.id);
      response.setHeader('x-cryptonode-run-id', result.run.id);
      response.setHeader('location', `/v1/runs/${result.run.id}`);
      if (result.replayed) response.setHeader('idempotency-replayed', 'true');
      sendJson(response, result.httpStatus, { run: result.run, replayed: result.replayed }, origin);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/guard') {
      const result = await billing.guard(authorization(), request.headers['idempotency-key'], await readJson(request));
      response.setHeader('x-tracepier-run-id', result.run.id);
      response.setHeader('x-cryptonode-run-id', result.run.id);
      if (result.replayed) response.setHeader('idempotency-replayed', 'true');
      sendJson(response, result.httpStatus, { decision: result.decision, ...(result.approval && { approval: result.approval }), run: result.run, replayed: result.replayed }, origin);
      return;
    }
    if (billing && request.method === 'POST' && url.pathname === '/v1/playbooks/run') {
      const body = await readJson(request);
      const result = await billing.runPlaybook(authorization(), request.headers['idempotency-key'], {
        toolId: body?.playbookId, arguments: body?.arguments, maxCostMicros: body?.maxCostMicros, expectedMode: body?.expectedMode,
      });
      response.setHeader('x-tracepier-run-id', result.run.id);
      response.setHeader('x-cryptonode-run-id', result.run.id);
      if (result.replayed) response.setHeader('idempotency-replayed', 'true');
      sendJson(response, result.httpStatus, { run: result.run, replayed: result.replayed }, origin);
      return;
    }
    const diffPath = request.method === 'GET' && url.pathname.match(/^\/v1\/runs\/([^/]+)\/diff$/);
    if (diffPath) {
      const { id } = customerStore.authorize(authorization(), 'runs:read');
      sendJson(response, 200, { diff: diffRun(customerStore, id, diffPath[1]) }, origin);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/playbooks/history') {
      const { id } = customerStore.authorize(authorization(), 'runs:read');
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 20;
      const toolId = url.searchParams.get('toolId') ?? undefined;
      if (toolId !== undefined && getToolDefinition(toolId)?.kind !== 'playbook') throw new AppError('toolId must be a Playbook.', { code: 'INVALID_ARGUMENT', status: 400 });
      sendJson(response, 200, { history: listSnapshots(customerStore, id, { toolId, subjectHash: url.searchParams.get('subjectHash') ?? undefined, limit }) }, origin);
      return;
    }
    if (url.pathname === '/v1/policy' && ['GET', 'PUT', 'DELETE'].includes(request.method)) {
      const body = request.method === 'PUT' ? await readJson(request, 32 * 1024) : null;
      const credential = customerStore.authorize(authorization(), request.method === 'GET' ? 'policy:read' : 'policy:write');
      const { id } = credential;
      const isPlaybook = (toolId) => getToolDefinition(toolId)?.kind === 'playbook';
      const actor = actorFor(request, credential);
      const policy = request.method === 'GET' ? getPolicy(customerStore, id)
        : setPolicy(customerStore, id, request.method === 'PUT' ? body : { rules: [] }, {
          isPlaybook, actor,
          onSaved: (version, rules) => recordAudit(customerStore, id, { actor, action: request.method === 'PUT' ? 'policy.saved' : 'policy.cleared', target: String(version), details: { rules: rules.length } }),
        });
      sendJson(response, 200, { policy }, origin);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/policy/versions') {
      const { id } = customerStore.authorize(authorization(), 'policy:read');
      sendJson(response, 200, { versions: listPolicyVersions(customerStore, id, { limit: url.searchParams.get('limit') ?? 50 }) }, origin);
      return;
    }
    const policyVersionPath = request.method === 'GET' && url.pathname.match(/^\/v1\/policy\/versions\/(\d{1,9})$/);
    if (policyVersionPath) {
      const { id } = customerStore.authorize(authorization(), 'policy:read');
      sendJson(response, 200, { policy: getPolicyVersion(customerStore, id, Number(policyVersionPath[1])) }, origin);
      return;
    }

    // Who am I: the calling key's type, mode, scopes, and (for agent keys) today's allowance.
    if (request.method === 'GET' && url.pathname === '/v1/me') {
      const credential = customerStore.authenticateCredential(authorization());
      sendJson(response, 200, {
        workspaceId: credential.id,
        key: credential.integrationKeyId
          ? { id: credential.integrationKeyId, label: credential.label, kind: credential.kind, mode: credential.mode, scopes: credential.scopes ?? ALL_SCOPES }
          : { id: null, label: credential.name, kind: credential.kind ?? 'session', mode: credential.mode ?? 'live', scopes: ALL_SCOPES },
        allowance: agentControls?.allowance(credential) ?? null,
      }, origin);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/allowance') {
      sendJson(response, 200, billing.allowance(authorization()), origin);
      return;
    }

    if (agentControls && request.method === 'GET' && url.pathname === '/v1/approvals') {
      const credential = customerStore.authorize(authorization(), 'approvals:read');
      const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
      sendJson(response, 200, { approvals: agentControls.listApprovals(credential.id, credential, { status: url.searchParams.get('status') ?? undefined, limit }) }, origin);
      return;
    }
    const approvalPath = agentControls && url.pathname.match(/^\/v1\/approvals\/([^/]+)(?:\/(approve|deny))?$/);
    if (approvalPath && approvalPath[1] !== 'verify') {
      const [, approvalId, decision] = approvalPath;
      if (request.method === 'GET' && !decision) {
        const credential = customerStore.authorize(authorization(), 'approvals:read');
        sendJson(response, 200, { approval: agentControls.getApproval(credential.id, credential, approvalId) }, origin);
        return;
      }
      if (request.method === 'POST' && decision) {
        const body = await readJson(request, 4_096);
        const credential = customerStore.authorize(authorization(), 'approvals:write');
        const approval = agentControls.decide(credential.id, credential, approvalId, { decision, ...(body.note !== undefined && { note: body.note }) }, { actor: actorFor(request, credential) });
        sendJson(response, 200, { approval }, origin);
        return;
      }
    }

    if (webhooks && url.pathname === '/v1/webhooks') {
      if (request.method === 'GET') {
        const { id } = customerStore.authorize(authorization(), 'webhooks:read');
        sendJson(response, 200, { endpoints: webhooks.list(id) }, origin);
        return;
      }
      if (request.method === 'POST') {
        const body = await readJson(request, 8 * 1024);
        const credential = customerStore.authorize(authorization(), 'webhooks:write');
        const created = webhooks.create(credential.id, body);
        recordAudit(customerStore, credential.id, { actor: actorFor(request, credential), action: 'webhook.created', target: created.endpoint.id, details: { url: created.endpoint.url, events: created.endpoint.events } });
        sendJson(response, 201, created, origin);
        return;
      }
    }
    const webhookPath = webhooks && url.pathname.match(/^\/v1\/webhooks\/([a-f0-9-]{36})(?:\/(enable|disable|rotate|test)|\/deliveries\/([a-f0-9-]{36})\/resend)?$/);
    if (webhookPath) {
      const [, webhookId, action, deliveryId] = webhookPath;
      if (request.method === 'GET' && !action && !deliveryId) {
        const { id } = customerStore.authorize(authorization(), 'webhooks:read');
        sendJson(response, 200, { endpoint: webhooks.get(id, webhookId) }, origin);
        return;
      }
      const writing = (request.method === 'PUT' && !action && !deliveryId) || (request.method === 'DELETE' && !action && !deliveryId) || (request.method === 'POST' && (action || deliveryId));
      if (writing) {
        const body = request.method === 'PUT' ? await readJson(request, 8 * 1024) : null;
        if (request.method === 'POST') await readJson(request, 1_024);
        const credential = customerStore.authorize(authorization(), 'webhooks:write');
        const { id } = credential;
        const actor = actorFor(request, credential);
        let payload;
        if (request.method === 'PUT') payload = { endpoint: webhooks.update(id, webhookId, body, {
          audit: () => recordAudit(customerStore, id, { actor, action: 'webhook.updated', target: webhookId }),
        }) };
        else if (request.method === 'DELETE') payload = webhooks.remove(id, webhookId);
        else if (deliveryId) payload = webhooks.resend(id, webhookId, deliveryId);
        else if (action === 'test') payload = webhooks.test(id, webhookId, { sentBy: actor });
        else if (action === 'rotate') payload = webhooks.rotate(id, webhookId);
        else payload = { endpoint: webhooks.setStatus(id, webhookId, action === 'enable' ? 'enabled' : 'disabled') };
        if (request.method === 'DELETE' || (request.method === 'POST' && action !== 'test')) {
          recordAudit(customerStore, id, { actor, action: `webhook.${deliveryId ? 'resent' : action ?? (request.method === 'DELETE' ? 'deleted' : 'updated')}`, target: webhookId });
        }
        sendJson(response, action === 'test' || deliveryId ? 202 : 200, payload, origin);
        return;
      }
    }
    if (watches && url.pathname === '/v1/watches') {
      if (request.method === 'GET') {
        sendJson(response, 200, { watches: watches.list(customerStore.authorize(authorization(), 'watches:read').id) }, origin);
        return;
      }
      if (request.method === 'POST') {
        const body = await readJson(request, 16 * 1024);
        const credential = customerStore.authorize(authorization(), 'watches:write');
        sendJson(response, 201, watches.create(credential.id, body, { credential, actor: actorFor(request, credential) }), origin);
        return;
      }
    }
    const watchPath = watches && url.pathname.match(/^\/v1\/watches\/([^/]+)(?:\/(pause|resume))?$/);
    if (watchPath) {
      const credential = customerStore.authorize(authorization(), request.method === 'GET' ? 'watches:read' : 'watches:write');
      const { id } = credential;
      const [, watchId, action] = watchPath;
      if (request.method === 'GET' && !action) {
        sendJson(response, 200, { watch: watches.get(id, watchId) }, origin);
        return;
      }
      if (request.method === 'DELETE' && !action) {
        sendJson(response, 200, watches.remove(id, watchId, { actor: actorFor(request, credential) }), origin);
        return;
      }
      if (request.method === 'POST' && action) {
        sendJson(response, 200, { watch: watches.setStatus(id, watchId, action === 'pause' ? 'paused' : 'active', {
          credential, actor: actorFor(request, credential),
        }) }, origin);
        return;
      }
    }
    const runPath = request.method === 'GET' && url.pathname.match(/^\/v1\/runs\/([^/]+)$/);
    if (runPath) {
      const run = billing.getRun(authorization(), runPath[1]);
      sendJson(response, 200, { run }, origin);
      return;
    }
  }

  if (request.method === 'POST' && url.pathname === '/v1/discover') {
    const body = await readJson(request);
    if (typeof body.query !== 'string' || body.query.trim().length < 2 || body.query.trim().length > 256) {
      throw new AppError('query must contain between 2 and 256 characters.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const discovery = discoverTools(body.query.trim(), body.network);
    sendJson(response, 200, { ...discovery, results: discovery.results.map(describeProvider), playbooks: discovery.playbooks.map(describeProvider) }, origin);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/v1/execute') {
    const executionClient = requestClient(request, response);
    const body = await readJson(request);
    if (typeof body.toolId !== 'string') throw new AppError('toolId is required.', { code: 'INVALID_ARGUMENT', status: 400 });
    // Raw source tools run only on a local server with the operator's own keys, never through a hosted gateway.
    const definition = getToolDefinition(body.toolId);
    if (gateway && definition && !isOffered(definition)) throw notOfferedError(definition);
    const args = body.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) {
      throw new AppError('arguments must be a JSON object.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const result = await executeTool(body.toolId, args, executionClient);
    sendJson(response, reportStatus(result), result, origin);
    return;
  }

  const research = request.method === 'POST' && researchRoutes.get(url.pathname);
  if (research) {
    const executionClient = requestClient(request, response);
    const input = await readJson(request);
    const result = await research(input, executionClient);
    sendJson(response, reportStatus(result), result, origin);
    return;
  }

  sendJson(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } }, origin);
}

// Every response carries X-Request-Id: the caller's own (up to 64 letters, digits, dots, dashes, or
// underscores) or a new one. Quote it when reporting a problem; internal error logs include it.
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

const server = createServer({ headersTimeout: 15_000, requestTimeout: 30_000 }, async (request, response) => {
  const supplied = request.headers['x-request-id'];
  const requestId = typeof supplied === 'string' && REQUEST_ID.test(supplied) ? supplied : randomUUID();
  response.setHeader('x-request-id', requestId);
  try {
    await route(request, response);
  } catch (error) {
    if (error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 0xff)) {
      logInternalError(error, requestId);
      response.setHeader('Retry-After', '1');
      sendJson(response, 503, { error: {
        code: 'GATEWAY_BUSY',
        message: 'The gateway is temporarily busy. Try again shortly.',
      } }, allowedOrigin(request.headers.origin));
      return;
    }
    const result = asErrorResponse(error);
    if (!(error instanceof AppError)) logInternalError(error, requestId);
    if (error?.code === 'CUSTOMER_AUTH_RATE_LIMITED') {
      response.setHeader('Retry-After', String(error.details.retryAfterSeconds));
    }
    sendJson(response, result.status, result.body, allowedOrigin(request.headers.origin));
  }
});

function logInternalError(error, requestId = null) {
  const sqliteCode = error?.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode) ? ` SQLite ${error.errcode}` : '';
  console.error(`TracePier internal error (${error?.code ?? error?.name ?? 'unknown'}${sqliteCode})${requestId ? ` request ${requestId}` : ''}`);
}

server.listen(config.port, config.host, () => {
  console.log(`TracePier API listening on http://${config.host}:${server.address().port}`);
  console.log(`TracePier mode: ${gateway ? 'managed' : 'local'}`);
  // Free answers built on the operator's CoinGecko key are fine under the hackathon terms; charging for them
  // needs a CoinGecko plan that allows it (docs/CONFIGURATION.md).
  if (paidManagedCoinGecko && !config.allowPaidManagedCoinGecko) {
    console.warn('TracePier: live runs are paid and use the operator CoinGecko key. Confirm your CoinGecko plan allows charging for products built on its data.');
  }
});
