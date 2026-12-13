import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SANDBOX_WORLD } from '../src/sandbox.mjs';
import { TOOL_DEFINITIONS } from '../src/registry.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { cardModel, crossChecks, formatUsd, nextStep, percent, readPayload, usd } from '../src/mcp-app-card.mjs';
import { outlookChartPrices, outlookUsd } from '../src/mcp-app-chart.mjs';
import { fullDecimal } from '../src/mcp-app-numbers.mjs';
import { handleMcpHttp } from '../src/mcp-http.mjs';
import { MCP_APP_MIME_TYPE, MCP_APPS_EXTENSION, RUN_CARD_HTML, RUN_CARD_URI } from '../src/mcp-apps.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const RUG = '9wTYUWmmS7Twz6KHppDsrH7Bi1DiTjssjh36r7yLj8Zq';
const CARD_TOOLS_HTTP = ['get_run_receipt', 'guard_action', 'run_playbook', 'run_quoted_tool'];
const CARD_TOOLS_STDIO = ['execute_tool'];
const UI_CLIENT = { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] } } };
const rows = (model) => Object.fromEntries(model.rows.map(({ label, value }) => [label, value]));

function assertCardResources(capabilities, tools, resources, read, cardTools) {
  assert.deepEqual(capabilities.extensions[MCP_APPS_EXTENSION], { mimeTypes: [MCP_APP_MIME_TYPE] });
  const linked = tools.filter((tool) => tool._meta?.ui).map(({ name }) => name).sort();
  assert.deepEqual(linked, cardTools);
  for (const tool of tools.filter(({ name }) => cardTools.includes(name))) {
    assert.equal(tool._meta.ui.resourceUri, RUN_CARD_URI);
    assert.equal(tool._meta['ui/resourceUri'], RUN_CARD_URI, 'the deprecated flat key is kept for older hosts');
  }
  const listed = resources.find(({ uri }) => uri === RUN_CARD_URI);
  assert.ok(listed, 'the card is listed');
  assert.equal(listed.mimeType, MCP_APP_MIME_TYPE);
  assert.equal(RUN_CARD_URI, 'ui://tracepier/v1.1/run-card.html');
  for (const old of ['tracepier','nodex']) assert.ok(resources.some(({ uri }) => uri === 'ui://' + old + '/v1/run-card.html'));
  for (let version = 1; version <= 20; version++) {
    assert.ok(resources.some(({ uri }) => uri === `ui://nodex/run-card-v${version}.html`), 'older clients can read their cached link');
  }
  const [content] = read.contents;
  assert.deepEqual([content.uri, content.mimeType, content.text], [RUN_CARD_URI, MCP_APP_MIME_TYPE, RUN_CARD_HTML]);
  assert.equal(content._meta.ui.prefersBorder, false);
}

test('card numbers stay short and cross-checks list disagreements first', () => {
  assert.equal(usd(0.0000123456), '$0.0₃1235');
  assert.equal(usd(0.0003), '$0.0₂3');
  assert.equal(usd(0.003), '$0.003');
  assert.equal(outlookUsd(0.1909759659), '$0.190976');
  assert.equal(outlookUsd(3e-12), '$0.0₁₀3');
  assert.equal(fullDecimal(usd(-0.0003)), '-$0.0003');
  assert.equal(fullDecimal(outlookUsd(3e-12)), '$0.000000000003');
  assert.equal(usd(0.99981234), '$0.9998');
  assert.equal(usd(142.123456), '$142.1235');
  assert.equal(usd(2), '$2.00');
  assert.equal(percent(-0.1011), '-0.1%');
  assert.equal(percent(30.6), '30.6%');
  assert.equal(percent(-0.001), '-0.001%');
  assert.equal(percent(0.0003), '0.0₂3%');
  assert.equal(percent(-0), '0%');
  assert.deepEqual(crossChecks([
    { field: 'liquidityUsd', values: { coingecko: 100, jupiter: 300 }, agree: false, spreadPct: 100 },
    { field: 'mintAuthority', values: { solana: 'revoked', coingecko: 'revoked', jupiter: 'revoked' }, agree: true },
    { field: 'decimals', values: { solana: 6, jupiter: null }, agree: null },
    { field: 'mintAuthority', values: { solana: 'revoked', coingecko: 'revoked' }, agree: true, subject: 'other' },
  ]), [
    { label: 'Liquidity', value: 'Sources differ by 100%', tone: 'warn' },
    { label: 'Mint authority', value: 'Sources agree in 2 of 2 checks', tone: 'ok' },
    { label: 'Token decimals', value: 'One source only', tone: 'muted' },
  ]);
  assert.equal(nextStep('pb.solana.guard', null, { verdict: 'review' }), 'Check the reasons with your agent before it goes ahead.', 'V1: TracePier only checks');
  assert.equal(nextStep('pb.solana.guard', null, { verdict: 'review', approval: { id: 'a', status: 'pending' } }), 'Approve or reject this in the TracePier dashboard. Your agent waits until then.');
  assert.equal(nextStep('pb.solana.exit_check', { playbook: {}, status: 'complete', riskLevel: 'unknown' }), 'Some checks could not finish. Run it again before you rely on the result.');
  assert.equal(nextStep('pb.solana.market_outlook', { playbook: {}, status: 'complete', riskLevel: 'low' }), null, 'the outlook gives its own decision');
});

test('the chart distinguishes small price moves and ignores whitespace when formatting ticks', () => {
  for (const [low, high] of [[0.191098, 0.191102], [0.0000000000191098, 0.0000000000191102]]) {
    const { format, minMove } = outlookChartPrices([{ low, high, close: high }, { time: 900 }]);
    assert.notEqual(format(low), format(high));
    assert.ok(Number(fullDecimal(format(low))) < Number(fullDecimal(format(high))));
    assert.ok(minMove > 0 && minMove < high - low);
  }
});

test('the run card is self-contained HTML that loads nothing from the network', () => {
  assert.match(RUN_CARD_HTML, /^<!doctype html>/);
  assert.match(RUN_CARD_HTML, /<html lang="en" data-theme="light">/);
  assert.match(RUN_CARD_HTML, /<section id="details"[^>]*>/);
  assert.doesNotMatch(RUN_CARD_HTML, /<(details|summary)\b|node\('(details|summary)'|→/);
  assert.match(RUN_CARD_HTML, /<script type="module">[\s\S]*export\{[^}]+\bas cardModel\b/);
  assert.equal((RUN_CARD_HTML.match(/<\/script>/g) ?? []).length, 1);
  assert.match(RUN_CARD_HTML, /TradingView Lightweight Charts™ v5\.4\.0/);
  for (const external of [/<link\b/i, /\bsrc=/i, /@import/i, /\bimport\s*\(/, /\bfetch\(/, /XMLHttpRequest|WebSocket|EventSource/]) {
    assert.doesNotMatch(RUN_CARD_HTML, external);
  }
});

test('the card model reads errors, unreadable results, and prices', () => {
  assert.equal(formatUsd(15_000), '$0.015');
  assert.equal(formatUsd(3_000), '$0.003');
  assert.equal(formatUsd(1_000_000), '$1.00');
  const failed = cardModel({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'INVALID_GATEWAY_KEY', message: 'A key is required.' } }) }] });
  assert.deepEqual(rows(failed), { Error: 'A key is required.' });
  assert.equal(cardModel({ content: [{ type: 'text', text: 'not json' }] }).rows[0].value, 'No readable result');
  assert.equal(readPayload(null), null);
  const markup = '<img src=x onerror=alert(1)>';
  const hostile = cardModel({ structuredContent: { run: { id: 'r', toolId: markup, toolName: markup, status: 'complete', billing: { chargedMicros: 3_000 }, result: { data: {} } } } });
  assert.equal(hostile.title, markup, 'values stay plain text; the view writes them with textContent');
});

test('HTTP MCP lists and serves the run card and links run tools to it', async () => {
  const dependencies = { billing: {}, listTools: () => [], inspectTool: () => null, discoverTools: () => ({}), sandboxWorld: () => null };
  let id = 0;
  const rpc = async (method, params) => {
    const response = await handleMcpHttp(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }), dependencies);
    const body = await response.json();
    assert.ifError(body.error);
    return body.result;
  };
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: UI_CLIENT, clientInfo: { name: 'apps-test', version: '1.0.0' } });
  const { tools } = await rpc('tools/list', {});
  const { resources } = await rpc('resources/list', {});
  const read = await rpc('resources/read', { uri: RUN_CARD_URI });
  assertCardResources(init.capabilities, tools, resources, read, CARD_TOOLS_HTTP);
  const cachedUri = 'ui://nodex/run-card-v18.html';
  const { contents: [cached] } = await rpc('resources/read', { uri: cachedUri });
  assert.equal(cached.uri, cachedUri);
  assert.equal(cached.mimeType, MCP_APP_MIME_TYPE);
  assert.equal(cached.text, RUN_CARD_HTML, 'pre-upgrade clients can still open the widget');
});

test('stdio MCP lists and serves the run card and links execute_tool to it', { timeout: 10_000 }, async (t) => {
  const child = spawn(process.execPath, ['src/mcp.mjs'], {
    cwd, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, CRYPTONODE_GATEWAY_URL: '', CRYPTONODE_API_KEY: '', CG_API_KEY: 'fixture-key', SOLANA_RPC_URL: '' },
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  let id = 0;
  const rpc = async (method, params) => {
    const requestId = ++id;
    const reply = once(lines, 'line');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
    const body = JSON.parse((await reply)[0]);
    assert.equal(body.id, requestId);
    assert.ifError(body.error);
    return body.result;
  };
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: UI_CLIENT, clientInfo: { name: 'apps-test', version: '1.0.0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const { tools } = await rpc('tools/list', {});
  const { resources } = await rpc('resources/list', {});
  const read = await rpc('resources/read', { uri: RUN_CARD_URI });
  assertCardResources(init.capabilities, tools, resources, read, CARD_TOOLS_STDIO);
});

test('all Playbooks run in the sandbox and return their own MCP Apps cards', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nodex-mcp-apps-'));
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path, { allowTestKeys: true });
  const { session } = store.createRegisteredAccount({ name: 'Desk', email: 'apps@example.test', passwordHash: 'fixture-only', monthlyLimit: 100 });
  const key = store.createIntegrationKey(session.id, { label: 'apps test', mode: 'test' });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const child = spawn(process.execPath, ['src/server.mjs', '--local-test-fixtures'], {
    cwd, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: path, CRYPTONODE_CATALOG: 'playbooks',
      CRYPTONODE_RATE_CARD: await readFile(new URL('../config/rate-card-v1.json', import.meta.url), 'utf8'),
      CRYPTONODE_ACCOUNTS: 'false', CRYPTONODE_PUBLIC_ORIGIN: '', CRYPTONODE_TRUSTED_PROXY_IP: '', PRIVY_APP_ID: '', PRIVY_APP_SECRET: '',
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_ATTESTATION_KEY_FILE: '', CG_API_KEY: '', JUPITER_API_KEY: '',
      SOLANA_RPC_URL: 'https://gateway-fixture.invalid/rpc',
    },
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    lines.close();
  });
  const [ready] = await once(lines, 'line');
  const baseUrl = ready.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  let id = 0;
  const mcp = async (method, params) => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const body = await response.json();
    assert.ifError(body.error);
    return body.result;
  };
  await mcp('initialize', { protocolVersion: '2025-11-25', capabilities: UI_CLIENT, clientInfo: { name: 'apps-test', version: '1.0.0' } });
  const check = async (tokenAddress, idempotencyKey) => {
    const quote = await mcp('tools/call', { name: 'quote_tool', arguments: { toolId: 'pb.solana.token_safety', arguments: { tokenAddress } } });
    assert.notEqual(quote.isError, true, JSON.stringify(quote.structuredContent));
    const result = await mcp('tools/call', { name: 'run_quoted_tool', arguments: { quoteId: quote.structuredContent.quote.id, arguments: { tokenAddress }, idempotencyKey } });
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.deepEqual(Object.keys(result).sort(), ['content', 'structuredContent'], 'the result shape is unchanged');
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }], 'other clients get the same JSON');
    return result;
  };

  const bonk = await check(BONK, 'apps-bonk');
  const { run } = bonk.structuredContent;
  assert.equal(run.result.data.playbook.id, 'pb.solana.token_safety');
  const card = cardModel(bonk);
  assert.equal(card.title, 'Token Safety Check');
  assert.equal(card.view.caption, 'Bonk · DezX…B263');
  assert.equal(card.view.presentation, 'token-safety');
  assert.match(card.view.headline, /permissions to create tokens and freeze accounts were removed/);
  assert.deepEqual(card.view.metrics.map(({ label, value }) => [label, value]), [
    ['Mint authority', 'Revoked'],
    ['Freeze authority', 'Revoked'],
    ['Top 10 holders', '30.6%'],
    ['Token price', '$0.0₄1988'],
  ]);
  assert.equal(card.view.metrics[3].exact, '$0.000001988');
  assert.deepEqual(card.sources, ['Solana', 'CoinGecko', 'Jupiter', 'Raydium']);
  assert.deepEqual(card.grade, { label: 'Low risk', tone: 'ok' });
  assert.equal(card.price, 'Test run · free');
  assert.ok(run.attestation?.signature, 'the gateway signs the receipt');
  assert.equal(card.receipt, 'Signature attached');

  const live = cardModel({ structuredContent: { ...bonk.structuredContent, run: { ...run, mode: undefined, billing: { ...run.billing, chargedMicros: 15_000 } } } });
  assert.equal(live.price, '$0.015');
  assert.equal(cardModel({ structuredContent: { run: { ...run, attestation: null } } }).receipt, 'No signed receipt');
  assert.equal(cardModel({ structuredContent: { run: { ...run, attestation: { signature: 'fixture' } } } }).receipt, 'No signed receipt');

  const receipt = await mcp('tools/call', { name: 'get_run_receipt', arguments: { runId: run.id } });
  assert.deepEqual(cardModel(receipt), card, 'a receipt read draws the same card');

  const rug = cardModel(await check(RUG, 'apps-rug'));
  assert.deepEqual(rug.view.metrics.map(({ value }) => value), ['Active', 'Active', '94.2%', '$0.0042']);
  assert.deepEqual(rug.grade, { label: 'High risk', tone: 'bad' });

  // V1 cards say what to do, show the cross-source checks, and credit CoinGecko when it answered.
  assert.equal(card.view.next, 'No blocking issues found. Permissions and holders can change, so check again before a large trade.');
  assert.equal(rug.view.next, 'Treat this token as unsafe until the issues above are fixed.');
  assert.deepEqual(card.view.checks.slice(0, 2), [
    { label: 'Mint authority', value: '3 sources agree', tone: 'ok' },
    { label: 'Freeze authority', value: '3 sources agree', tone: 'ok' },
  ]);
  assert.deepEqual(card.attribution, { label: 'Data by CoinGecko', url: 'https://www.coingecko.com/en/api/' });
  assert.ok(RUN_CARD_HTML.includes('id="details-toggle"') && RUN_CARD_HTML.includes('aria-expanded="false"'), 'details start collapsed');

  // run_playbook: one call quotes and runs, a retry with the same key replays, and it refuses non-Playbooks.
  const oneCall = await mcp('tools/call', { name: 'run_playbook', arguments: { playbookId: 'pb.solana.token_safety', arguments: { tokenAddress: BONK }, idempotencyKey: 'one-call-bonk' } });
  assert.notEqual(oneCall.isError, true, JSON.stringify(oneCall.structuredContent));
  assert.equal(oneCall.structuredContent.run.result.data.playbook.id, 'pb.solana.token_safety');
  assert.equal(oneCall.structuredContent.replayed, false);
  assert.equal(cardModel(oneCall).title, 'Token Safety Check');
  const again = await mcp('tools/call', { name: 'run_playbook', arguments: { playbookId: 'pb.solana.token_safety', arguments: { tokenAddress: BONK }, idempotencyKey: 'one-call-bonk' } });
  assert.equal(again.structuredContent.replayed, true);
  assert.equal(again.structuredContent.run.id, oneCall.structuredContent.run.id);
  const noKey = await mcp('tools/call', { name: 'run_playbook', arguments: { playbookId: 'pb.solana.peg_health', arguments: SANDBOX_WORLD.playbookExamples.find(({ toolId }) => toolId === 'pb.solana.peg_health').arguments } });
  assert.notEqual(noKey.isError, true, JSON.stringify(noKey.structuredContent));
  for (const [playbookId, code] of [['cn.solana.new_pool_screen', 'NOT_A_PLAYBOOK'], ['pb.solana.guard', 'USE_GUARD_ACTION'], ['pb.solana.nope', 'UNKNOWN_TOOL']]) {
    const refused = await mcp('tools/call', { name: 'run_playbook', arguments: { playbookId, arguments: {} } });
    assert.equal(refused.isError, true, playbookId);
    assert.equal(refused.structuredContent.error.code, code, playbookId);
  }
  // V1 returns the compact answer only.
  const full = await mcp('tools/call', { name: 'run_playbook', arguments: { playbookId: 'pb.solana.token_safety', arguments: { tokenAddress: BONK, format: 'full' } } });
  assert.equal(full.isError, true);
  // The same one-call run over REST.
  const rest = await fetch(`${baseUrl}/v1/playbooks/run`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json', 'idempotency-key': 'rest-one-call' },
    body: JSON.stringify({ playbookId: 'pb.solana.token_safety', arguments: { tokenAddress: BONK } }),
  });
  assert.equal(rest.status, 200);
  assert.equal((await rest.json()).run.result.data.playbook.id, 'pb.solana.token_safety');
  // V1 MCP leaves out the data-tool and bookkeeping tools.
  const v1Tools = (await mcp('tools/list', {})).tools.map(({ name }) => name).sort();
  assert.deepEqual(v1Tools, ['discover_tools', 'get_run_receipt', 'get_test_world', 'guard_action', 'list_playbooks', 'quote_tool', 'run_playbook', 'run_quoted_tool']);

  const partial = structuredClone(bonk.structuredContent);
  partial.run.result.data.status = 'partial';
  partial.run.result.data.coverage = partial.run.result.data.coverage.map((item) => (item.provider === 'jupiter' ? { ...item, status: 'failed' } : item));
  const partialCard = cardModel({ structuredContent: partial });
  assert.deepEqual(partialCard.sources, ['Solana', 'CoinGecko', 'Raydium']);
  assert.match(partialCard.coverage, /partial result/);
  partial.run.result.data.status = 'no_data';
  assert.equal(cardModel({ structuredContent: partial }).grade.label, 'No data');

  const cardSections = new Map([
    ['pb.solana.check_call', 'Candidate pools'],
    ['pb.solana.second_wave', 'Buying activity'],
    ['pb.solana.still_in', 'Observed token balances'],
    ['pb.solana.price_exit', 'Estimated proceeds'],
    ['pb.solana.replay_trade', 'Trade history'],
    ['pb.solana.fee_pools', 'Recent pool activity'],
    ['pb.solana.compare_ranges', 'Range outcomes in SOL'],
    ['pb.solana.lp_session', 'Position history'],
    ['pb.solana.reset_or_wait', 'Position outcomes in SOL'],
    ['pb.solana.fees_vs_hold', 'LP compared with holding'],
    ['pb.solana.keep_up', 'Timing comparison'],
    ['pb.solana.trade_or_lp', 'Outcomes in SOL'],
    ['pb.solana.what_changed', 'Measured fields'],
    ['pb.solana.pre_trade_check', 'Route'],
    ['pb.solana.launch_triage', 'Shortlisted pools'],
    ['pb.solana.price_sanity', 'Price comparison'],
    ['pb.solana.market_outlook', '4-hour price chart'],
    ['pb.solana.peg_health', 'Selling into USDT'],
    ['pb.solana.yield_check', 'Withdrawals'],
    ['pb.solana.pool_move_explain', 'Liquidity movements'],
    ['pb.solana.transfer_preflight', 'Destination checks'],
    ['pb.solana.tx_preflight', 'Balance changes'],
    ['pb.solana.exit_check', 'Exit execution'],
    ['pb.solana.wallet_health', 'Tokens with a price'],
    ['pb.solana.lst_health', 'Value per staking token'],
    ['pb.solana.token_safety_batch', 'Token comparison'],
    ['pb.solana.guard', 'Decision reasons'],
  ]);
  assert.deepEqual(
    SANDBOX_WORLD.playbookExamples.map(({ toolId }) => toolId).sort(),
    TOOL_DEFINITIONS.filter(({ kind }) => kind === 'playbook').map(({ id }) => id).sort(),
  );
  for (const { toolId, arguments: args } of SANDBOX_WORLD.playbookExamples) {
    if (toolId === 'pb.solana.token_safety') continue;
    const quoted = await mcp('tools/call', { name: 'quote_tool', arguments: { toolId, arguments: args, maxCostMicros: 0 } });
    assert.equal(quoted.structuredContent.quote.maxCostMicros, 0, toolId);
    const result = await mcp('tools/call', {
      name: 'run_quoted_tool', arguments: { quoteId: quoted.structuredContent.quote.id, arguments: args, idempotencyKey: toolId },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.equal(result.structuredContent.run.billing.chargedMicros, 0);
    assert.equal(result.structuredContent.run.mode, 'test');
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }]);
    const model = cardModel(result);
    if (toolId === 'pb.solana.launch_triage') {
      // Older receipts and the sandbox have no five-minute observations.
      assert.ok(!model.view.sections.some(s=>s.title === 'Last 5 minutes'));
      const recent = structuredClone(result.structuredContent);
      const pools = recent.run.result.data.summary.shortlist;
      pools[0].activity = {volume5mUsd:123, traders5m:0, volumePace:2};
      const section = cardModel({structuredContent:recent}).view.sections.find(s=>s.title === 'Last 5 minutes');
      assert.deepEqual(section.columns, ['Pool', 'Volume', 'Traders', 'Pace']);
      assert.deepEqual(section.entries[0].slice(2), ['0','2×']);
      assert.equal(section.entries.length,pools.length);
    }
    const expected = cardSections.get(toolId);
    assert.ok(model.view?.headline, toolId + ' leads with an explanation');
    assert.ok(model.view?.sections.some(({ title }) => title === expected), toolId + ' renders ' + expected);
    const saved = await mcp('tools/call', { name: 'get_run_receipt', arguments: { runId: result.structuredContent.run.id } });
    assert.deepEqual(cardModel(saved), model, toolId + ' receipt renders the same card');
    if (toolId === 'pb.solana.yield_check') assert.equal(model.view.sections[0].scale, 100);
    if (toolId === 'pb.solana.pre_trade_check') {
      assert.equal(model.view.metrics[0].value, '$62.63');
      assert.equal(model.view.metrics[2].value, '-0.1%', 'percentages keep at most two decimals');
      assert.equal(model.view.sections.find(({ title }) => title === 'Token and quote details').detail, true);
    }
    if (toolId === 'pb.solana.tx_preflight') {
      // A plain SOL payment is a payment, not a drain: nothing comes back, and that is expected.
      assert.equal(model.view.metrics[0].value, 'Passed');
      assert.deepEqual(model.grade, { label: 'Low risk', tone: 'ok' });
      assert.deepEqual(model.view.checks, [{ label: 'SOL sent', value: '2 sources agree', tone: 'ok' }]);
      assert.equal(result.structuredContent.run.result.data.signals.find(({ id }) => id === 'balance_changes').severity, 'info');
    }
    if (toolId === 'pb.solana.market_outlook') {
      assert.equal(model.grade.label, 'Watch for a break');
      assert.equal(model.view.caption, 'BONK · 4 hours');
      assert.deepEqual(model.sources, ['CoinGecko', 'Jupiter', 'Solana']);
      assert.equal(quoted.structuredContent.quote.maxProviderCalls, 8);
      assert.equal(result.structuredContent.run.result.data.coverage.length, 7);
      assert.deepEqual(model.view.sections[0].chart.levels.map(({ label }) => label), ['Target', 'Trigger', 'Invalidation']);
      assert.equal(model.view.presentation, 'market-outlook');
      assert.deepEqual(model.view.metrics.map(({ label }) => label), ['Spot price', 'Market trend', '24-hour volume']);
      assert.ok(model.view.sections.find(({ title }) => title === 'Trading play').detail);
      assert.ok(result.structuredContent.run.attestation);
    }
    if (toolId !== 'pb.solana.guard') continue;
    const guard = await mcp('tools/call', { name: 'guard_action', arguments: {
      ...args, maxCostMicros: 0, idempotencyKey: 'sandbox-guard-card',
    } });
    assert.equal(guard.structuredContent.decision.verdict, 'allow');
    assert.equal(cardModel(guard).grade.label, 'Allow');
  }

  const bitcoin = SANDBOX_WORLD.nativeBitcoinExample;
  const btcQuote = await mcp('tools/call', { name: 'quote_tool', arguments: { ...bitcoin, maxCostMicros: 0 } });
  assert.equal(btcQuote.structuredContent.quote.maxProviderCalls, 5);
  const btcReply = await mcp('tools/call', { name: 'run_quoted_tool', arguments: {
    quoteId: btcQuote.structuredContent.quote.id, arguments: bitcoin.arguments, idempotencyKey: 'apps-native-bitcoin',
  } });
  assert.equal(btcReply.structuredContent.run.billing.chargedMicros, 0);
  assert.ok(btcReply.structuredContent.run.attestation?.signature);
  const btc = cardModel(btcReply);
  assert.equal(btc.view.caption, 'BTC · 4 hours');
  assert.equal(btc.view.sections[0].chart.candles.length, 24);
  assert.ok(btc.view.sections.find(({ title }) => title === 'Price and liquidity checks').entries.some(([label]) => label === 'Jupiter cbBTC reference'));

  const doge = SANDBOX_WORLD.coinMarketExample;
  const dogeQuote = await mcp('tools/call', { name: 'quote_tool', arguments: { ...doge, maxCostMicros: 0 } });
  const dogeReply = await mcp('tools/call', { name: 'run_quoted_tool', arguments: {
    quoteId: dogeQuote.structuredContent.quote.id, arguments: doge.arguments, idempotencyKey: 'apps-coin-market',
  } });
  const dogeRun = dogeReply.structuredContent.run;
  assert.equal(dogeRun.status, 'complete');
  assert.equal(dogeRun.billing.chargedMicros, 0);
  assert.ok(dogeRun.attestation?.signature);
  assert.equal(cardModel(dogeReply).view.sections[0].chart.candles.length, 24);

  const jup = SANDBOX_WORLD.jupTimeframeExample;
  const jupQuote = await mcp('tools/call', { name: 'quote_tool', arguments: { ...jup, maxCostMicros: 0 } });
  const jupReply = await mcp('tools/call', { name: 'run_quoted_tool', arguments: {
    quoteId: jupQuote.structuredContent.quote.id, arguments: jup.arguments, idempotencyKey: 'apps-jup-15m',
  } });
  const jupRun = jupReply.structuredContent.run;
  assert.equal(jupRun.status, 'complete');
  assert.equal(jupRun.billing.chargedMicros, 0);
  assert.ok(jupRun.attestation?.signature);
  const jupModel = cardModel(jupReply);
  assert.equal(jupModel.view.caption, 'JUP · 15 minutes');
  assert.equal(jupModel.view.sections[0].chart.timeframe, '15m');
  assert.equal(jupModel.view.sections[0].chart.candles.length, 24);

  const failure = cardModel({ structuredContent: {
    decision: { verdict: 'review', reasons: ['The check is still running.'] },
    run: { toolId: 'pb.solana.guard', status: 'running', result: null },
  } });
  assert.deepEqual(failure.view.decision, { label: 'Review required', tone: 'warn' });
  assert.equal(failure.view.sections[0].lines[0], 'The check is still running.');
});
