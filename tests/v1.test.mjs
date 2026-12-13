import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256Hex } from '../src/canonical.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { SANDBOX_WORLD } from '../src/sandbox.mjs';
import { cardModel } from '../src/mcp-app-card.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));

// The V1 rate card makes the entire default catalog free.
test('V1 lists 28 free Playbooks and the landing page says runs are free', { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'nodex-v1-'));
  const path = join(directory, 'gateway.sqlite');
  const store = new GatewayStore(path, { allowTestKeys: true });
  const { session } = store.createRegisteredAccount({ name: 'Desk', email: 'v1@example.test', passwordHash: 'fixture-only', monthlyLimit: 100 });
  const key = store.createIntegrationKey(session.id, { label: 'v1 test', mode: 'test' });
  const live = store.createIntegrationKey(session.id, { label: 'v1 live' });
  const agent = store.createIntegrationKey(session.id, { label: 'v1 agent', kind: 'agent', mode: 'test', dailyActionLimitMicros: 100_000_000, approvalAboveMicros: 1_000_000 });
  const recipient = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';
  const historical = store.createKey({ name: 'Before beta', monthlyLimit: 100 });
  store.creditBalance(historical.id, { amountMicros: 30_000, reference: 'before-beta-credit' });
  const oldQuote = store.createQuote({
    id: randomUUID(), keyId: historical.id, toolId: 'pb.solana.transfer_preflight', inputHash: sha256Hex(canonicalJson({ recipient })),
    maxCostMicros: 15_000, priceMicros: 15_000, maxProviderCalls: 5, pricingVersion: 'old-paid',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
  store.close();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['src/server.mjs', '--local-test-fixtures'], {
    cwd, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: path, CRYPTONODE_CATALOG: '',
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

  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health.features.catalog, 'playbooks');
  assert.equal(health.features.freeRuns, true);

  const catalog = await (await fetch(`${baseUrl}/v1/tools`)).json();
  const listed = catalog.tools.filter(({ supersededBy }) => !supersededBy);
  assert.equal(listed.length, 28);
  assert.ok(listed.every(({ kind, pricing }) => kind === 'playbook' && pricing?.maxCostMicros === 0));

  const landing = await (await fetch(baseUrl)).text();
  assert.match(landing, /<h3>Free during the beta\.<\/h3>/);
  assert.match(landing, /<dt>Price per run<\/dt><dd>Free<\/dd>/);
  assert.match(landing, /Live Playbook runs are free during the beta/);
  assert.doesNotMatch(landing, /\{\{[^}]+\}\}/);
  // The landing page shows only what V1 serves: no approvals, agent limits, balances, or V2 teasers.
  assert.doesNotMatch(landing, /approval line|daily USD limit|Approve|Coming in V2|V2 feature|approvals:read|your balance/i);
  assert.match(landing, /Check before your agent acts\./);
  // The page shows recorded sandbox output, and its numbers and verdicts match the sandbox.
  assert.doesNotMatch(landing, /class="orbit/);
  assert.deepEqual([...landing.matchAll(/<span class="sec-n">(\d+)<\/span>/g)].map((match) => match[1]), ['01', '02', '03', '04', '05']);
  assert.doesNotMatch(landing, /class="fn"|data-scene=|landing-scenes\.js|id="words"|Watch again/);
  assert.match(landing, /You don’t need a wallet or any crypto to try it\./);
  assert.equal((await fetch(`${baseUrl}/landing-scenes.js`)).status, 404);
  assert.match(landing, /data-copy="#close-setup-prompt"/);
  assert.match(landing, /id="close-setup-prompt"/);
  const sandboxRun = async (path, idempotencyKey, input) => (await fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey }, body: JSON.stringify(input),
  })).json();
  // Exercise exactly the examples returned to a new API client, including the dedicated Guard route.
  const { playbookExamples } = await (await fetch(`${baseUrl}/v1/sandbox`)).json();
  assert.deepEqual(playbookExamples.map(x => x.toolId).sort(), listed.map(x => x.id).sort());
  const skillGuide = await (await fetch(`${baseUrl}/SKILL.md`)).text();
  assert.doesNotMatch(skillGuide, /<!-- (end-)?beta-desks -->/);
  for (const { toolId, arguments: args } of playbookExamples) {
    assert.ok(skillGuide.includes(toolId), toolId);
    const { run } = toolId === 'pb.solana.guard'
      ? await sandboxRun('/v1/guard', 'example-guard', args)
      : await sandboxRun('/v1/playbooks/run', 'example-' + toolId, { playbookId: toolId, arguments: args, maxCostMicros: 0 });
    assert.equal(run?.toolId, toolId);
    // The Launch Triage fixture deliberately lacks some evidence.
    assert.equal(run.result.data.status, toolId === 'pb.solana.launch_triage' ? 'partial' : 'complete', toolId);
    assert.equal(run.billing.chargedMicros, 0, toolId);
    assert.ok(run.attestation?.signature, toolId);
  }
  const bonk = (await sandboxRun('/v1/playbooks/run', 'landing-bonk', { playbookId: 'pb.solana.token_safety', arguments: { tokenAddress: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' } })).run.result.data;
  assert.equal(bonk.riskLevel, 'low');
  assert.ok(landing.includes(`${bonk.summary.holders.top10Pct}% of supply`) && landing.includes(`<span class="jn">${bonk.summary.holders.top10Pct}</span>`));
  const liquidity = bonk.checks.find(({ field }) => field === 'liquidityUsd');
  assert.ok(landing.includes(`<span class="jn">${liquidity.spreadPct}</span>`) && landing.includes(`${liquidity.spreadPct.toFixed(1)}% apart`));
  assert.ok(bonk.coverage.every(({ status }) => status === 'success'), 'the simplified card names all four sources');
  // The phone shows the real run card, fed a recorded test run that matches the sandbox apart from times and request IDs.
  assert.match(landing, /class="phone"[\s\S]*?data-run-card="\/landing-run\.json"/);
  assert.match((await fetch(baseUrl)).headers.get('content-security-policy'), /frame-src 'self'/);
  assert.equal((await fetch(`${baseUrl}/run-card/frame`)).status, 200);
  const stored = await fetch(`${baseUrl}/landing-run.json`);
  assert.equal(stored.headers.get('content-type'), 'application/json');
  const recorded = await stored.json();
  assert.equal(recorded.mode, 'test');
  assert.equal(recorded.toolId, 'pb.solana.token_safety');
  const stable = ({ riskLevel, summary: { authorities, holders }, checks, signals, coverage }) => ({ riskLevel, authorities, holders, checks, signals, coverage: coverage.map(({ provider, status }) => ({ provider, status })) });
  assert.deepEqual(stable(recorded.result.data), stable(bonk));
  const card = cardModel({ structuredContent: { run: recorded } });
  assert.equal(card.title, 'Token Safety Check');
  assert.ok(card.view, 'the card draws the Token Safety view');
  assert.equal(card.price, 'Test run · free');
  const verdicts = [...landing.matchAll(/<span class="grade(?: bad)?">(Allow|Deny)<\/span>/g)].map((match) => match[1].toLowerCase());
  const guardExamples = ['Allowed transfer', 'Denied transfer to a token account', 'Swap 1 SOL for BONK', 'Swap into the scam token']
    .map((title) => SANDBOX_WORLD.examples.find((example) => example.title === title));
  const decided = [];
  for (const [index, example] of guardExamples.entries()) decided.push(await sandboxRun('/v1/guard', `landing-guard-${index}`, example.input));
  assert.deepEqual(decided.map(({ decision }) => decision.verdict), verdicts);
  const scam = decided[3].run.result.data.signals.find(({ id }) => id === 'output_top10_holder_concentration');
  assert.match(scam.title, /94\.2%/);
  assert.ok(decided[1].run.result.data.signals.some(({ title }) => /token account, not a wallet/.test(title)));

  // Approvals and agent limits are V2. V1 Guard only checks: no approval request, no agent allowance.
  const swap = SANDBOX_WORLD.examples.find(({ input }) => input.action === 'swap').input;
  const guarded = await (await fetch(`${baseUrl}/v1/guard`, {
    method: 'POST', headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json', 'idempotency-key': 'v1-guard' },
    body: JSON.stringify(swap),
  })).json();
  assert.ok(['allow', 'review', 'deny'].includes(guarded.decision.verdict));
  assert.equal(guarded.approval, undefined);
  assert.equal(guarded.decision.approval, undefined);
  assert.equal(guarded.decision.agent, undefined);
  assert.ok(!guarded.decision.matched.some(({ ruleId }) => ruleId.startsWith('agent-')), 'the $1 approval line on the key is not applied');
  assert.equal((await fetch(`${baseUrl}/v1/approvals`, { headers: { authorization: `Bearer ${agent.token}` } })).status, 404);
  assert.equal((await (await fetch(`${baseUrl}/v1/me`, { headers: { authorization: `Bearer ${agent.token}` } })).json()).allowance, null);
  const llms = await (await fetch(`${baseUrl}/llms.txt`)).text();
  assert.doesNotMatch(llms, /v1\/approvals|Guard, approvals|keys, approvals/, 'no approval requests in V1 (Wallet Health’s token approvals are a different thing)');
  assert.match(llms, /\/PLAYBOOK-CARDS\.md/);
  const [guide, frame, anonymousReceipt] = await Promise.all([
    fetch(`${baseUrl}/PLAYBOOK-CARDS.md`),
    fetch(`${baseUrl}/run-card/frame?run=${guarded.run.id}`),
    fetch(`${baseUrl}/v1/runs/${guarded.run.id}`),
  ]);
  assert.equal(guide.status, 200);
  assert.match(await guide.text(), /summary\.chart\.candles/);
  assert.equal(frame.status, 200);
  assert.match(frame.headers.get('content-security-policy'), /sandbox allow-scripts.*default-src 'none'.*frame-ancestors 'self'/);
  assert.doesNotMatch(await frame.text(), new RegExp(guarded.run.id));
  assert.equal(anonymousReceipt.status, 401);

  // A live workspace with no balance can still quote and run a free Playbook.
  const balance = await (await fetch(`${baseUrl}/v1/balance`, { headers: { authorization: `Bearer ${live.token}` } })).json();
  assert.equal(balance.availableMicros, 0);
  const historicalAuth = { authorization: `Bearer ${historical.token}` };
  const oldRun = await fetch(`${baseUrl}/v1/runs`, {
    method: 'POST', headers: { ...historicalAuth, 'content-type': 'application/json', 'idempotency-key': 'before-beta' },
    body: JSON.stringify({ quoteId: oldQuote.id, arguments: { recipient } }),
  });
  assert.equal(oldRun.status, 409);
  assert.equal((await oldRun.json()).error.code, 'QUOTE_PLAN_CHANGED');
  assert.deepEqual(await (await fetch(`${baseUrl}/v1/balance`, { headers: historicalAuth })).json(), {
    currency: 'USD', availableMicros: 30_000, reservedMicros: 0,
  });
  const freeQuote = await fetch(`${baseUrl}/v1/quotes`, {
    method: 'POST',
    headers: { authorization: `Bearer ${live.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'pb.solana.transfer_preflight', arguments: { recipient } }),
  });
  assert.equal(freeQuote.status, 201, JSON.stringify(await freeQuote.clone().json()));
  assert.equal((await freeQuote.json()).quote.maxCostMicros, 0);
  const freeRun = await fetch(`${baseUrl}/v1/playbooks/run`, {
    method: 'POST',
    headers: { authorization: `Bearer ${live.token}`, 'content-type': 'application/json', 'idempotency-key': 'v1-free-live' },
    body: JSON.stringify({ playbookId: 'pb.solana.transfer_preflight', arguments: { recipient } }),
  });
  const freeBody = await freeRun.json();
  assert.notEqual(freeRun.status, 402, JSON.stringify(freeBody));
  assert.equal(freeBody.run.billing.chargedMicros, 0);

  // A computed tool is not offered in V1, and the error points at a Playbook.
  const quote = await fetch(`${baseUrl}/v1/quotes`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ toolId: 'cn.solana.batch_prices', arguments: {} }),
  });
  assert.equal(quote.status, 410);
  const { error } = await quote.json();
  assert.equal(error.code, 'TOOL_NOT_OFFERED');
  assert.match(error.message, /pb\.solana\.price_sanity/);
});

// December 11, 2026: V1 runs on TracePier's own CoinGecko key, so users need no key, and the agent features are a V2 teaser.
async function startManaged(t, rateCard, { accounts = false, origin = '', paidManaged = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'nodex-v1-managed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: join(directory, 'gateway.sqlite'), CRYPTONODE_CATALOG: '',
      CRYPTONODE_RATE_CARD: rateCard, CG_MANAGED_ACCESS: 'true', CG_ALLOW_PAID_MANAGED_RUNS: String(paidManaged), CG_API_KEY: 'cg-fixture-not-a-key',
      CRYPTONODE_ACCOUNTS: String(accounts), CRYPTONODE_PUBLIC_ORIGIN: origin, CRYPTONODE_TRUSTED_PROXY_IP: '', PRIVY_APP_ID: '', PRIVY_APP_SECRET: '',
      CRYPTONODE_PROVIDER_KEY_SECRET_FILE: '', CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_ATTESTATION_KEY_FILE: '', JUPITER_API_KEY: '',
      SOLANA_RPC_URL: 'https://gateway-fixture.invalid/rpc',
    },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  // Resolves once stderr matches; the warning comes on its own pipe, so it can arrive after stdout.
  const stderrMatches = (pattern) => new Promise((resolve) => {
    const check = () => { if (pattern.test(stderr)) resolve(stderr); };
    check();
    child.stderr.on('data', check);
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  // Collect lines as they come: two lines can arrive in one chunk, so a second once() could miss the second.
  const stdout = [];
  const started = new Promise((resolve) => lines.on('line', (line) => { stdout.push(line); if (stdout.length === 2) resolve(); }));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await done;
    lines.close();
  });
  await started;
  const [ready] = stdout;
  return { baseUrl: ready.match(/http:\/\/127\.0\.0\.1:\d+/)[0], stderr: () => stderr, stderrMatches };
}

test('V1 on the operator CoinGecko key needs no user key and shows the Agents teaser', { timeout: 10_000 }, async (t) => {
  const { baseUrl, stderr } = await startManaged(t, await readFile(new URL('../config/rate-card-v1.json', import.meta.url), 'utf8'), { accounts: true });
  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health.features.coinGeckoManaged, true);
  assert.equal(health.features.freeRuns, true);
  assert.equal(health.features.providerKeys, true, 'accounts are on, as in production');

  const catalog = await (await fetch(`${baseUrl}/v1/tools`)).json();
  assert.ok(catalog.tools.every(({ requiresWorkspaceKey }) => !requiresWorkspaceKey), 'no Playbook asks for the user’s key');

  const landing = await (await fetch(baseUrl)).text();
  assert.doesNotMatch(landing, /your own key/i);
  assert.match(landing, /you do not need a CoinGecko key/);

  const dashboard = await (await fetch(`${baseUrl}/dashboard`)).text();
  assert.match(dashboard, /<a href="#agents" data-view="agents">/);
  assert.match(dashboard, /Connect TracePier\. Get a crypto agent\./);
  assert.match(dashboard, /Coming in V2/);
  assert.doesNotMatch(stderr(), /operator CoinGecko key/, 'free runs do not warn');
});

test('the server warns when paid runs use the operator CoinGecko key', { timeout: 10_000 }, async (t) => {
  const { baseUrl, stderrMatches } = await startManaged(t, await readFile(new URL('../config/rate-card-2026-12-11.json', import.meta.url), 'utf8'));
  const health = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(health.features.freeRuns, false);
  assert.match(await stderrMatches(/live runs are paid and use the operator CoinGecko key/), /Confirm your CoinGecko plan/);
});

test('hosted paid rates on managed CoinGecko require explicit operator eligibility', { timeout: 10_000 }, async (t) => {
  const rateCard = await readFile(new URL('../config/rate-card-2026-12-11.json', import.meta.url), 'utf8');
  const origin = 'https://nodex-test.invalid';
  const directory = await mkdtemp(join(tmpdir(), 'nodex-v1-rate-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const refused = spawnSync(process.execPath, ['src/server.mjs'], {
    cwd, encoding: 'utf8', timeout: 5_000,
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', CRYPTONODE_GATEWAY_DB: join(directory, 'gateway.sqlite'), CRYPTONODE_CATALOG: 'playbooks',
      CRYPTONODE_RATE_CARD: rateCard, CG_MANAGED_ACCESS: 'true', CG_ALLOW_PAID_MANAGED_RUNS: 'false', CG_API_KEY: 'cg-fixture-not-a-key',
      CRYPTONODE_ACCOUNTS: 'false', CRYPTONODE_PUBLIC_ORIGIN: origin, CRYPTONODE_TRUSTED_PROXY_IP: '', PRIVY_APP_ID: '', PRIVY_APP_SECRET: '',
      CRYPTONODE_SOLANA_PAYMENT_NETWORK: '', CRYPTONODE_SIGNUP_CREDIT_MICROS: '',
    },
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /require CG_ALLOW_PAID_MANAGED_RUNS=true/);
  const { baseUrl } = await startManaged(t, rateCard, { origin, paidManaged: true });
  const { features } = await (await fetch(`${baseUrl}/health`)).json();
  assert.equal(features.freeRuns, false);
  assert.equal(features.coinGeckoManaged, true);
});
