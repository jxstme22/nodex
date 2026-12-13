// Disposable loopback service. Keep developer .env, databases, production keys and wallets out of this run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { verifyAttestation } from '../src/attestations.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';

// Exercise the modern wire protocol only against the disposable gateway.
// The staging and deployment checks keep their original legacy contract.
async function checkExtensions(origin, token) {
  const version = '2026-07-28';
  const extensions = { 'io.modelcontextprotocol/skills': {}, 'io.modelcontextprotocol/tasks': {}, 'io.modelcontextprotocol/events': {} };
  const signal = AbortSignal.timeout(15_000);
  const options = { redirect:'error', signal };
  const meta = {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientInfo': { name:'tracepier-local-check', version:'1' },
    'io.modelcontextprotocol/clientCapabilities': { extensions },
  };
  async function rpc(method, params = {}, authenticated = false) {
    const id = randomUUID();
    const name = method === 'resources/read' ? params.uri : params.name ?? params.taskId;
    const response = await fetch(origin + '/mcp', {
      ...options, method:'POST', headers:{
        accept:'application/json, text/event-stream', 'content-type':'application/json',
        'mcp-protocol-version':version, 'mcp-method':method,
        ...(name && { 'mcp-name':name }),
        ...(authenticated && { authorization:'Bearer ' + token }),
      },
      body:JSON.stringify({ jsonrpc:'2.0', id, method, params:{ ...params, _meta:meta } }),
    });
    assert.equal(response.status, 200, method);
    const raw = await response.text();
    const reply = response.headers.get('content-type')?.startsWith('text/event-stream')
      ? raw.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))).find(msg => msg.id === id)
      : JSON.parse(raw);
    assert.ok(reply?.id === id && reply.result && !reply.error && !reply.result.isError, method + ' ' + (params.name ?? ''));
    return reply.result;
  }
  const { capabilities } = await rpc('server/discover');
  for (const extension of Object.keys(extensions)) assert.ok(capabilities.extensions[extension], extension);
  const { skills } = await rpc('skills/list');
  assert.equal(skills.length, 6);
  for (const skill of skills) {
    const { uri } = skill;
    assert.deepEqual((await rpc('skills/get', { uri })).skill, skill);
    const { contents:[file] } = await rpc('resources/read', { uri });
    assert.equal(file.uri, uri);
    assert.ok(file.mimeType === 'text/markdown' && file.text.startsWith('---\n'));
  }
  const { tools } = await rpc('tools/list', {}, true);
  assert.ok(tools.some(t => t.name === 'investigate_wallets'));
  const { keys } = await (await fetch(origin + '/.well-known/tracepier-attestation.json', options)).json();
  const { playbookExamples } = await (await fetch(origin + '/v1/sandbox', options)).json();
  const example = id => playbookExamples.find(p => p.toolId === 'pb.solana.' + id).arguments;
  const { wallet } = example('lp_session');
  const { walletAddress, tokenAddress } = example('replay_trade');
  const call = (name, args) => rpc('tools/call', { name, arguments:args }, true);
  const { events } = await rpc('events/list');
  assert.equal(events.length,8);
  const runSafety = async () => (await call('run_playbook',{
    playbookId:'pb.solana.token_safety', arguments:example('token_safety'),
    expectedMode:'test', maxCostMicros:0, idempotencyKey:randomUUID(),
  })).structuredContent.run;
  const seed = await runSafety();
  const poll = cursor => rpc('events/poll',{name:'playbook.completed', arguments:{runId:seed.id},cursor},true);
  const initial = await poll(null);
  assert.ok(initial.cursor && initial.events.length === 0);
  const next = await runSafety();
  const batch = await poll(initial.cursor);
  assert.deepEqual(batch.events.map(e=>e.eventId),[next.id]);
  assert.deepEqual((await poll(initial.cursor)).events,batch.events);
  assert.deepEqual((await poll(batch.cursor)).events,[]);
  console.log('PASS · MCP Events · baseline, delivery, replay and quiet poll');
  const seen = new Set();
  async function investigate(question, first) {
    const args = { ...question, idempotencyKey:randomUUID(), expectedMode:'test', maxCostMicros:0 };
    let task = await call('investigate_wallets', args);
    assert.equal(task.resultType, 'task');
    const { taskId } = task;
    assert.ok(taskId);
    do {
      if (task.status === 'working') await wait(task.pollIntervalMs, undefined, { signal });
      task = await rpc('tasks/get', { taskId }, true);
      assert.equal(task.taskId, taskId);
    } while (task.status === 'working');
    assert.equal(task.status, 'completed');
    assert.equal((await call('investigate_wallets', args)).taskId, taskId);
    assert.ok(!task.result.isError);
    const { report, dataMode, chargedMicros } = task.result.structuredContent;
    assert.ok(dataMode === 'test' && chargedMicros === 0 && report.status === 'complete');
    assert.equal(report.mode, question.mode);
    const [row] = report.wallets;
    assert.equal(row.wallet, question.wallets[0]);
    assert.equal(row.timing.seconds, 60);
    assert.deepEqual(row.receipts.map(r => r.toolId), ['pb.solana.' + first, 'pb.solana.keep_up']);
    for (const { runId, toolId } of row.receipts) {
      const { run } = (await call('get_run_receipt', { runId })).structuredContent;
      assert.ok(run.id === runId && run.toolId === toolId && run.mode === 'test' && run.result.sandbox);
      const { subject } = run.result.data;
      assert.equal(subject.wallet ?? subject.walletAddress, row.wallet);
      if (question.mode === 'trader') assert.equal(subject.tokenAddress, question.tokenAddress);
      assert.ok(run.usage.attemptedProviderCalls === 0 && run.billing.chargedMicros === 0);
      assert.deepEqual(verifyAttestation(run.attestation, keys, run.result), { valid:true, resultMatches:true });
      const { payload } = run.attestation;
      assert.ok(payload.runId === runId && payload.toolId === toolId && payload.chargedMicros === 0);
      seen.add(runId);
    }
  }
  await Promise.all([
    investigate({ mode:'lp', wallets:[wallet] }, 'lp_session'),
    investigate({ mode:'trader', wallets:[walletAddress], tokenAddress }, 'replay_trade'),
  ]);
  assert.equal(seen.size, 4);
  console.log('PASS · MCP discovery and six Skills · LP and trader tasks · four signed sandbox receipts');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'tracepier-local-'));
const path = join(work, 'local.sqlite');
let server, exited;
try {
  for (const name of ['src', 'config','package.json']) cpSync(join(root, name), join(work, name), {recursive:true});
  symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'), 'junction');
  const db = new GatewayStore(path, { allowTestKeys: true });
  let key;
  try {
    const { session } = db.createRegisteredAccount({
      name:'Sandbox', email:'sandbox@example.test', passwordHash:'disabled', monthlyLimit:1000,
    });
    key = db.createIntegrationKey(session.id, {mode:'test'});
  } finally {
    db.close();
  }
  server = spawn(process.execPath, ['src/server.mjs', '--local-test-fixtures'], {
    cwd:work, stdio:['ignore','pipe','inherit'],
    env:{
      HOST:'127.0.0.1', PORT:'0', TRACEPIER_GATEWAY_DB:path, TRACEPIER_CATALOG:'playbooks',
      TRACEPIER_ACCOUNTS:'false', TRACEPIER_WATCHES:'false',
      TRACEPIER_RATE_CARD:readFileSync(join(work,'config/rate-card-v1.json'),'utf8'),
    },
  });
  exited = once(server, 'exit');
  const lines = createInterface({input:server.stdout});
  const [ready] = await Promise.race([
    once(lines, 'line', {signal:AbortSignal.timeout(15000)}),
    exited.then(() => { throw new Error('Local gateway stopped before startup.'); }),
  ]);
  const origin = ready.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  if (!origin) throw new Error('Expected a loopback gateway.');
  const check = spawn(process.execPath, ['scripts/staging-check.mjs',origin], {
    cwd:root, env:{TRACEPIER_STAGING_TEST_KEY:key.token}, stdio:'inherit', timeout:90000,
  });
  const [code] = await once(check,'exit');
  process.exitCode = code ?? 1;
  if (code === 0) await checkExtensions(origin, key.token);
} finally {
  server?.kill();
  await exited;
  rmSync(work, {recursive:true, force:true});
}
