// Use a disposable staging workspace with default test-key scopes and at least
// 56 sandbox runs remaining. Pass TRACEPIER_STAGING_TEST_KEY via the environment.
// node scripts/staging-check.mjs http://127.0.0.1:8788
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { verifyAttestation } from '../src/attestations.mjs';
import { cardModel } from '../src/mcp-app-card.mjs';
import { MCP_APP_MIME_TYPE, MCP_APPS_EXTENSION, RUN_CARD_HTML, RUN_CARD_URI } from '../src/mcp-apps.mjs';

const target = process.argv[2];
const token = process.env.TRACEPIER_STAGING_TEST_KEY ?? process.env.NODEX_STAGING_TEST_KEY;
const protocolVersion = '2025-11-25';
let stage = 'configuration';
let sequence = 0;

// Report only local labels and HTTP statuses. Even a malformed gateway
// response, unexpected redirect or network exception must not echo the key.
class CheckFailure extends Error {}
function check(ok, label) {
  if (!ok) throw new CheckFailure(label);
}

async function request(path, { body, key, auth = true, status = 200 } = {}) {
  const response = await fetch(target + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: {
      ...(auth && { authorization: 'Bearer ' + token }),
      ...(body && { 'content-type': 'application/json' }),
      ...(key && { 'idempotency-key': key }),
      ...(path === '/mcp' && { accept: 'application/json, text/event-stream', 'mcp-protocol-version': protocolVersion }),
    },
    body: body && JSON.stringify(body),
  });
  check(response.status === status, path + ' returned HTTP ' + response.status);
  if (status === 200) return response.json();
  await response.body?.cancel();
}

async function rpc(method, params = {}) {
  const id = ++sequence;
  const reply = await request('/mcp', { body: { jsonrpc: '2.0', id, method, params } });
  check(reply.jsonrpc === '2.0' && reply.id === id && reply.result && !reply.error && !reply.result.isError, 'MCP ' + method);
  return reply.result;
}

async function call(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  check(result.structuredContent && result.content?.[0]?.text === JSON.stringify(result.structuredContent), name + ' text fallback');
  return result.structuredContent;
}

function verifyRun(run, toolId, keys) {
  const expected = toolId === 'pb.solana.launch_triage' ? 'partial' : 'complete';
  check(run?.mode === 'test' && run.result?.sandbox && run.toolId === toolId && run.result.data.playbook.id === toolId, 'sandbox identity');
  check(run.status === expected && run.result.data.status === expected && run.httpStatus === 200, 'result status');
  check(run.billing.pricingVersion === 'sandbox' && run.billing.priceMicros === 0 && run.billing.maxCostMicros === 0 &&
    run.billing.chargedMicros === 0 && run.usage.attemptedProviderCalls === 0, 'zero cost and no live calls');
  const signature = verifyAttestation(run.attestation, keys, run.result);
  check(signature.valid && signature.resultMatches, 'Ed25519 signature or signed result hash');
  const { payload } = run.attestation;
  check(payload.runId === run.id && payload.quoteId === run.quoteId && payload.toolId === toolId && payload.status === expected &&
    payload.chargedMicros === 0 && payload.pricingVersion === 'sandbox', 'receipt binding');
}

async function verifyMcp() {
  const { capabilities } = await rpc('initialize', {
    protocolVersion, capabilities: { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
    clientInfo: { name: 'tracepier-staging-check', version: '1' },
  });
  check(capabilities.extensions?.[MCP_APPS_EXTENSION]?.mimeTypes?.includes(MCP_APP_MIME_TYPE), 'MCP Apps negotiation');
  const { tools } = await rpc('tools/list');
  check(isDeepStrictEqual(tools.map(t => t.name).sort(), [
    'discover_tools', 'get_run_receipt', 'get_test_world', 'guard_action', 'list_playbooks', 'quote_tool', 'run_playbook', 'run_quoted_tool',
  ]), 'V1 MCP tools');
  check(RUN_CARD_URI === 'ui://tracepier/v1.1/run-card.html', 'candidate card version');
  for (const name of ['guard_action', 'run_playbook', 'run_quoted_tool', 'get_run_receipt']) {
    const meta = tools.find(t => t.name === name)._meta;
    check(meta?.ui?.resourceUri === RUN_CARD_URI && meta['ui/resourceUri'] === RUN_CARD_URI, 'card binding for ' + name);
  }
  const { resources } = await rpc('resources/list');
  for (const name of ['tracepier', 'nodex']) {
    check(resources.some(r => r.uri === 'ui://' + name + '/v1/run-card.html'), 'prior V1 card');
  }
  for (let n = 1; n <= 20; n++) {
    check(resources.some(r => r.uri === 'ui://nodex/run-card-v' + n + '.html' && r.mimeType === MCP_APP_MIME_TYPE), 'card v' + n);
  }
  const { contents: [card] } = await rpc('resources/read', { uri: RUN_CARD_URI });
  check(card.uri === RUN_CARD_URI && card.mimeType === MCP_APP_MIME_TYPE && card.text === RUN_CARD_HTML, 'card HTML differs from the local release');
}

async function main() {
  check(process.argv.length === 3 && /^https?:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}$/.test(target), 'supply a loopback origin with an explicit port');
  check(token && !/\s/.test(token), 'set TRACEPIER_STAGING_TEST_KEY in the environment');
  const rates = JSON.parse(readFileSync(new URL('../config/rate-card-v1.json', import.meta.url), 'utf8'));
  const ids = Object.keys(rates.tools).sort();
  check(ids.length === 28 && rates.version === '2026-12-12-v1-free' && ids.every(id => rates.tools[id] === 0), 'local free rate card');
  stage = 'staging gateway';
  const { ok, features } = await request('/health', { auth: false });
  check(ok && features.catalog === 'playbooks' && features.freeRuns && features.attestations && features.history, 'expected free, signed V1 Playbooks');
  const me = await request('/v1/me');
  check(me.key?.mode === 'test' && me.key.id, 'refusing to run without a test integration key');
  check(me.allowance === null && (await request('/v1/allowance')).allowance === null, 'unexpected V2 allowance');
  await request('/v1/approvals', { status: 404 });
  const balance = await request('/v1/balance');
  const { keys } = await request('/.well-known/tracepier-attestation.json', { auth: false });
  stage = 'MCP tools and widgets';
  await verifyMcp();
  stage = 'catalog';
  const catalog = await request('/v1/tools', { auth: false });
  const api = await request('/v1/playbooks', { auth: false });
  const mcp = await call('list_playbooks', {});
  check(api.contract?.revision === 2, 'Playbook contract');
  for (const list of [catalog.tools, api.playbooks, mcp.playbooks]) {
    check(isDeepStrictEqual(list.map(t => t.id).sort(), ids), 'public Playbook IDs');
    check(list.every(t => t.kind === 'playbook' && t.pricing?.maxCostMicros === 0 && t.pricing.version === rates.version), 'free Playbook pricing');
  }
  const { playbookExamples } = await request('/v1/sandbox', { auth: false });
  check(isDeepStrictEqual(playbookExamples.map(e => e.toolId).sort(), ids), 'sandbox coverage');
  const seen = new Set();
  for (const { toolId, arguments: args } of playbookExamples) {
    const guard = toolId === 'pb.solana.guard';
    const body = guard ? { ...args, maxCostMicros: 0 } : { playbookId: toolId, arguments: args, maxCostMicros: 0 };
    for (const via of ['REST', 'MCP']) {
      stage = via + ' ' + toolId;
      const key = randomUUID();
      const send = () => via === 'REST'
        ? request(guard ? '/v1/guard' : '/v1/playbooks/run', { body, key })
        : call(guard ? 'guard_action' : 'run_playbook', { ...body, idempotencyKey: key });
      const output = await send();
      const { run, decision } = output;
      verifyRun(run, toolId, keys);
      check(!seen.has(run.id) && output.replayed === false, 'new run ID');
      seen.add(run.id);
      if (guard) check(decision?.verdict === 'allow' && !decision.agent && !decision.approval && !output.approval, 'V1 Guard verdict');
      const card = cardModel({ structuredContent: output });
      check(card.view?.headline && card.price === 'Test run · free' && card.receipt === 'Signature attached', 'card model');
      const retry = await send();
      check(retry.replayed === true && isDeepStrictEqual(retry.run, run), 'duplicate request must replay the original receipt');
      const saved = via === 'REST' ? await request('/v1/runs/' + encodeURIComponent(run.id)) : await call('get_run_receipt', { runId: run.id });
      check(isDeepStrictEqual(saved.run, run), 'stored receipt');
    }
  }
  stage = 'final balance';
  check(isDeepStrictEqual(balance, await request('/v1/balance')), 'sandbox changed the balance');
  console.log('PASS · 28 free Playbooks via REST and MCP · V2 off · V1.1 card and 22 prior URIs');
  console.log('PASS · 56 signed test runs, 56 replays, 56 stored receipts · expected partial Launch Triage · unchanged balance');
}

main().catch(error => {
  console.error('FAIL · ' + stage + ' · ' + (error instanceof CheckFailure ? error.message : 'connection or response error'));
  process.exitCode = 1;
});
