import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const task = 'Find Solana pools from the last 24 hours above $50,000, then investigate the most active.';

function launch(t, entry, ...args) {
  const child = spawn(process.execPath, ['--import', './tests/fixtures/coingecko-fetch.mjs', entry, ...args], {
    cwd,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env,
      CG_API_KEY: 'fixture-key',
      CG_API_BASE_URL: 'https://pro-api.coingecko.com/api/v3',
      CG_API_KEY_HEADER: 'x-cg-pro-api-key',
      CRYPTONODE_GATEWAY_URL: '',
      CRYPTONODE_API_KEY: '',
      CRYPTONODE_GATEWAY_DB: '',
      CRYPTONODE_RATE_CARD: '',
      CRYPTONODE_ACCOUNTS: 'false',
      CRYPTONODE_PUBLIC_ORIGIN: '',
      CRYPTONODE_DOCS_URL: '',
      CRYPTONODE_TRUSTED_PROXY_IP: '',
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '',
      PRIVY_APP_ID: '',
      PRIVY_APP_SECRET: '',
      PRIVY_CLIENT_ID: '',
      SOLANA_RPC_URL: '',
      PORT: '0',
      HOST: '127.0.0.1',
    },
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  return { child, lines };
}

function checkReport(report) {
  assert.equal(report.status, 'complete');
  assert.deepEqual(report.steps.map(({ workflow }) => workflow), ['solana_pool_scout', 'token_due_diligence']);
  assert.equal(report.results.scout.policy.minLiquidityUsd, 50_000);
  assert.equal(report.selectedPool.tokenAddress, report.results.review.token.address);
  assert.equal(report.claims.find(({ metric }) => metric === 'Token price').value, 123.45);
  const tokenInfoSources = report.evidence.filter(({ toolId }) => toolId === 'cg.onchain.token_info');
  assert.equal(tokenInfoSources.length, 2);
  assert.equal(tokenInfoSources[0].requestId, tokenInfoSources[1].requestId);
  assert.ok(report.claims.every((claim) => claim.evidenceIds.every((id) => report.evidence.some((entry) => entry.id === id && entry.requestId && entry.sourceUrl))));
  assert.doesNotMatch(JSON.stringify(report), /fixture-key/);
}

test('REST serves the console and runs a source-linked agent follow-up', { timeout: 5000 }, async (t) => {
  const { lines } = launch(t, 'src/server.mjs');
  const [ready] = await once(lines, 'line');
  const baseUrl = ready.split('listening on ')[1];
  const landing = await (await fetch(baseUrl)).text();
  const heroTitle = landing.match(/<h1 id="hero-title">([\s\S]*?)<\/h1>/)?.[1].replace(/<[^>]+>/g, '');
  assert.equal(heroTitle, 'Power up your agent');
  assert.match(landing, /<title>TracePier · Power up your agent<\/title>/);
  assert.match(landing, /data-copy="#landing-setup-prompt"/);
  assert.doesNotMatch(landing, /\{\{[^}]+\}\}/);
  const catalog = await (await fetch(`${baseUrl}/v1/tools`)).json();
  // V1 lists Playbooks only: no data tools, no research or rankings pages.
  assert.equal(catalog.counts.tools, 0);
  assert.equal(catalog.counts.playbooks, 28);
  assert.match(landing, new RegExp(`Explore ${catalog.counts.playbooks} Playbooks`));
  assert.match(landing, new RegExp(`See ${catalog.counts.playbooks} Playbooks`));
  assert.doesNotMatch(landing, /href="\/(?:tools|rankings)"/);
  // The eight groups group all 28 Playbooks, in order, and no claim that TracePier sells raw data.
  const groups = [...landing.matchAll(/<h3 class="fh-t">([^<]+)<\/h3>\s*<span class="mono-label">0\d<\/span>/g)].map((match) => match[1]);
  assert.deepEqual(groups, ['Trenching', 'Meteora LP', 'Follow a wallet', 'Check a token', 'Before a trade', 'Before it signs', 'Read the market', 'Wallets and yield']);
  const listed = [...landing.matchAll(/<ul class="pu-pbs"[\s\S]*?<\/ul>/g)].flatMap(([list]) => [...list.matchAll(/href="\/playbooks\?tool=([^"]+)"/g)].map((match) => match[1]));
  assert.deepEqual(listed.sort(), catalog.tools.filter(({ kind }) => kind === 'playbook').map(({ id }) => id).sort());
  assert.doesNotMatch(landing, /data tools|raw data from one source|research skills/i);
  assert.equal(catalog.counts.tools + catalog.counts.playbooks + catalog.counts.superseded, catalog.tools.length);
  assert.doesNotMatch(landing, /id="(?:snippet-code|tool-response)"/);
  // The hero video loads under the page CSP and answers byte ranges, which Safari needs before it plays.
  const video = landing.match(/<video class="hero-video" src="([^"]+)" poster="([^"]+)"/);
  assert.ok(video);
  // Keep both media URLs inert until the desktop layout mounts the video.
  assert.match(landing, /<template id="hero-film">\s*<video class="hero-video"[^>]*><\/video>\s*<\/template>/);
  assert.doesNotMatch(landing.match(/<video class="hero-video"[^>]*>/)[0], /\sloop[\s>]/);
  const hero = landing.match(/<section class="hero"[\s\S]*?<\/section>/)?.[0];
  assert.match(hero, /class="hero-card"[\s\S]*?<h1 id="hero-title">Power up your agent<\/h1>[\s\S]*?id="landing-setup-prompt"/);
  assert.doesNotMatch(hero, /class="hc-map"/);
  assert.match(landing.slice(landing.indexOf(hero) + hero.length), /<section class="stats"[\s\S]*?class="hc-map"[\s\S]*?class="stats-row framed"/);
  const prompt = hero.match(/<code [^>]*id="landing-setup-prompt"[^>]*>(.*?)<\/code>/)?.[1];
  assert.equal(prompt?.replace(/<[^>]+>/g, ''), 'Set up TracePier using https://tracepier.fun/SKILL.md');
  assert.match(hero, new RegExp('href="/playbooks">Explore ' + catalog.counts.playbooks + ' Playbooks'));
  assert.match(hero, /href="\/investigate">Try the demo/);
  assert.match(landing, /href="\/investigate\?live=1">Run a fresh check/);
  assert.doesNotMatch(hero, /Get started/);
  assert.doesNotMatch(landing, /class="hero-pause"/);
  for (const provider of ['jupiter', 'raydium']) {
    const path = '/brand/' + provider + '.svg';
    assert.ok(landing.includes(path));
    const mark = await fetch(baseUrl + path);
    assert.equal(mark.headers.get('content-type'), 'image/svg+xml');
  }
  assert.match((await fetch(baseUrl)).headers.get('content-security-policy'), /media-src 'self'/);
  const logo = await fetch(baseUrl + '/brand/tracepier-icon.png');
  assert.equal(logo.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await logo.arrayBuffer());
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 512]);
  const full = await fetch(`${baseUrl}${video[1]}`);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  const size = Number(full.headers.get('content-length'));
  await full.body.cancel();
  const head = await fetch(`${baseUrl}${video[1]}`, { headers: { range: 'bytes=0-11' } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-range'), `bytes 0-11/${size}`);
  assert.equal(Buffer.from(await head.arrayBuffer()).subarray(4, 8).toString(), 'ftyp');
  const tail = await fetch(`${baseUrl}${video[1]}`, { headers: { range: 'bytes=-10' } });
  assert.equal(tail.headers.get('content-range'), `bytes ${size - 10}-${size - 1}/${size}`);
  assert.equal((await tail.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(`${baseUrl}${video[1]}`, { headers: { range: `bytes=${size}-` } })).status, 416);
  assert.equal((await fetch(`${baseUrl}${video[2]}`)).headers.get('content-type'), 'image/jpeg');
  // V1 sends the research console, the data-tool shelf, and rankings to the Playbooks page.
  for (const [path, target] of [['/console', '/playbooks'], ['/tools', '/playbooks'], ['/rankings', '/playbooks'], ['/tools?tool=pb.solana.peg_health', '/playbooks?tool=pb.solana.peg_health']]) {
    const moved = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
    assert.equal(moved.status, 302, path);
    assert.equal(moved.headers.get('location'), target, path);
  }
  // A Playbook keeps its playground, where a person enters inputs and runs it.
  assert.equal((await fetch(`${baseUrl}/console?tool=pb.solana.peg_health`, { redirect: 'manual' })).status, 200);
  const tools = await (await fetch(`${baseUrl}/playbooks`)).text();
  const login = await (await fetch(`${baseUrl}/login`)).text();
  assert.match(tools, /<h1 id="catalog-title">Playbooks<\/h1>/);
  assert.match(login, /<title>Sign in · TracePier<\/title>/);
  assert.match(login, /id="privy-email-form"/);
  assert.match(login, /Sign-in powered by <strong>Privy<\/strong>/);
  assert.match(login, /id="access-loading"/);
  assert.match(login, /id="access-screen"[^>]* hidden>/);
  const publicHeader = (page) => page.match(/<header class="site-head framed"[\s\S]*?<\/header>/)?.[0].replace(' aria-current="page"', '');
  const header = publicHeader(landing);
  assert.match(header, /href="\/login"><span>Get started<\/span>/);
  assert.match(header, /href="\/agent-guide">Agent guide/);
  assert.match(header, /aria-disabled="true"[^>]*>Docs/);
  assert.equal(publicHeader(tools), header);
  const agentGuide = await fetch(baseUrl + '/agent-guide');
  assert.match(agentGuide.headers.get('content-type'), /^text\/html/);
  const agentGuidePage = await agentGuide.text();
  assert.equal(publicHeader(agentGuidePage), header);
  assert.match(agentGuidePage, /href="\/dashboard#start"/);
  assert.match(agentGuidePage, /href="\/SKILL.md"/);
  assert.equal(publicHeader(login), undefined);
  assert.doesNotMatch(tools, /Sign in with Privy/);
  assert.match(login, /Bitcoin coin drawn in ASCII characters/);
  for (const label of ['Continue with Google', 'Continue with GitHub', 'Connect a wallet']) assert.ok(login.includes(label));
  assert.equal((await fetch(`${baseUrl}/docs`)).status, 404);
  const dashboard = await (await fetch(`${baseUrl}/dashboard`)).text();
  assert.match(dashboard, /<main id="dashboard-main"/);
  assert.match(dashboard, /id="privy-email-form"/);
  assert.doesNotMatch(dashboard, /data-view="resources"|id="view-resources"/);
  assert.match(dashboard, /id="agent-setup"/);
  const ranks = await (await fetch(`${baseUrl}/v1/rankings?days=30`)).json();
  assert.equal(ranks.status, 'unavailable');
  assert.equal(ranks.window.days, 30);
  assert.equal(ranks.totals.catalog, catalog.counts.playbooks);
  assert.equal((await fetch(`${baseUrl}/v1/rankings?days=1`)).status, 400);
  // Computed tools stay registered but V1 does not offer them; the error names the Playbook to use.
  const computed = await fetch(`${baseUrl}/v1/tools/cn.solana.new_pool_screen`);
  assert.equal(computed.status, 410);
  assert.match((await computed.json()).error.message, /TracePier runs Playbooks/);
  // Raw source tools stay registered for local use but are not offered: no listing, no inspection.
  assert.ok(catalog.tools.every((entry) => entry.class !== 'source'));
  const raw = await fetch(`${baseUrl}/v1/tools/cg.onchain.pool_megafilter`);
  assert.equal(raw.status, 410);
  assert.equal((await raw.json()).error.details.use, 'pb.solana.launch_triage');
  const invalid = await fetch(`${baseUrl}/v1/research`, { method: 'POST', body: 'null' });
  assert.equal(invalid.status, 400);
  const response = await fetch(`${baseUrl}/v1/research`, { method: 'POST', body: JSON.stringify({ query: task }) });
  assert.equal(response.status, 200);
  checkReport(await response.json());
});

test('MCP initializes, lists tools, and executes the same agent follow-up', { timeout: 5000 }, async (t) => {
  const { child, lines } = launch(t, 'src/mcp.mjs');
  let id = 0;
  function send(method, params, requestId) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
  }
  async function call(method, params) {
    const requestId = ++id;
    const pending = once(lines, 'line');
    send(method, params, requestId);
    const [line] = await pending;
    const reply = JSON.parse(line);
    assert.equal(reply.id, requestId);
    assert.ifError(reply.error);
    return reply.result;
  }
  const init = await call('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1.0.0' }, capabilities: {} });
  assert.equal(init.serverInfo.name, 'tracepier');
  assert.equal(init.serverInfo.icons[0].src, 'https://tracepier.fun/brand/tracepier-icon.png');
  send('notifications/initialized');
  const { tools } = await call('tools/list', {});
  assert.ok(tools.some((tool) => tool.name === 'run_research'));
  const research = await call('tools/call', { name: 'run_research', arguments: { query: task } });
  assert.notEqual(research.isError, true);
  checkReport(research.structuredContent);
});

test('CLI prints the same agent follow-up as JSON', { timeout: 5000 }, async (t) => {
  const { child, lines } = launch(t, 'src/cli.mjs', 'research', task);
  const done = once(child, 'exit');
  const output = [];
  for await (const line of lines) output.push(line);
  const [code] = await done;
  assert.equal(code, 0);
  checkReport(JSON.parse(output.join('\n')));
});
