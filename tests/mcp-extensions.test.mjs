import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { GatewayStore } from '../src/gateway-store.mjs';
import { handleMcpHttp } from '../src/mcp-http.mjs';
import { createMcpTasks } from '../src/mcp-tasks.mjs';
import { TASKS_EXTENSION } from '../src/mcp-research.mjs';
import { MCP_SKILLS_EXTENSION } from '../src/mcp-skills.mjs';
import { MCP_APPS_EXTENSION, RUN_CARD_URI } from '../src/mcp-apps.mjs';

const lp = { wallets:['vjyJ2fX8UKJyNZu8ZM9dvzdzjKdsHFGsYVNuDarnhYR'], idempotencyKey:'local-first', expectedMode:'test' };
const extension = { extensions:{ [TASKS_EXTENSION]:{} } };
const revision = '2026-07-28';
const v1 = ['list_playbooks', 'discover_tools', 'run_playbook', 'quote_tool', 'run_quoted_tool', 'guard_action', 'get_run_receipt'];

// Real gateway keys and database with a controlled billing boundary. The
// loopback suite checks real signed results. Here we can stop between steps.
function fixture(t) {
  const store = new GatewayStore(':memory:', { allowTestKeys: true });
  const { session } = store.createRegisteredAccount({
    name:'Research', email:'test@example.test', passwordHash:'disabled', monthlyLimit:100,
  });
  const mint = scopes => store.createIntegrationKey(session.id, { mode:'test', scopes });
  const first = mint();
  const queue = createMcpTasks({ store });
  const calls = [];
  const records = new Map();
  const billing = {
    getRun(auth, id) {
      store.authorize(auth,'runs:read');
      return { ...records.get(id), resultOmitted:billing.withhold === id };
    },
    async runPlaybook(authorization, key, step) {
      calls.push({ key, step });
      await billing.block?.();
      const run = {
        id:crypto.randomUUID(), mode:'test', status:'failed', toolId:step.toolId,
        billing:{ priceMicros:0, chargedMicros:0, maxCostMicros:0 },
      };
      records.set(run.id,run);
      return { run };
    },
  };
  t.after(async () => { await queue.close(); store.close(); });
  let id = 0;
  async function rpc(method, params = {}, {
    key = first, cap = extension, legacy = false, catalog = 'playbooks', tasks = true,
    name = method === 'resources/read' ? params.uri : params.name ?? params.taskId,
  } = {}) {
    const authorization = key ? 'Bearer ' + key.token : undefined;
    const headers = { accept:'application/json, text/event-stream', 'content-type':'application/json',
      'mcp-protocol-version':legacy ? '2025-11-25' : revision };
    if (!legacy) {
      headers['mcp-method'] = method;
      if (name) headers['mcp-name'] = name;
      params = { ...params, _meta:{
        'io.modelcontextprotocol/protocolVersion':revision,
        'io.modelcontextprotocol/clientInfo':{ name:'test', version:'1' },
        'io.modelcontextprotocol/clientCapabilities':cap,
      }};
    }
    const body = JSON.stringify({ jsonrpc:'2.0', method, id:++id, params });
    const reply = await handleMcpHttp(new Request('http://localhost/mcp', { method:'POST', headers, body }), {
      authorization, catalog, billing, researchTasks:tasks ? queue : null,
      authorizeResearch:() => store.authorize(authorization,'playbooks:run'),
    });
    assert.equal(reply.headers.get('cache-control'),'no-store');
    return reply.json();
  }
  const begin = (args = {}, options) => rpc('tools/call',{ name:'investigate_wallets', arguments:{ ...lp, ...args } },options);
  return { rpc, begin, mint, calls, billing, store, revoke:() => store.revokeIntegrationKey(session.id, first.id) };
}

test('gateway isolates Skills, Tasks and cards across versions, public requests and profiles', async t => {
  const { rpc } = fixture(t);
  const { capabilities, _meta } = (await rpc('server/discover', {}, { key:null })).result;
  const serverInfo = _meta['io.modelcontextprotocol/serverInfo'];
  assert.deepEqual(serverInfo.icons[0], {
    src: 'https://tracepier.fun/brand/tracepier-icon.png', mimeType: 'image/png', sizes: ['512x512'],
  });
  assert.deepEqual(Object.keys(capabilities.extensions).sort(),[MCP_APPS_EXTENSION,MCP_SKILLS_EXTENSION,TASKS_EXTENSION].sort());
  const names = async opts => (await rpc('tools/list', {}, opts)).result.tools.map(tool => tool.name);
  assert.deepEqual(await names(), [...v1,'investigate_wallets']);
  assert.deepEqual(await names({cap:{}}),v1);
  const { resources } = (await rpc('resources/list', {}, { key:null })).result;
  assert.equal(resources.filter(r => r.uri.startsWith('skill://')).length,6);
  assert.ok(resources.some(r => r.uri === RUN_CARD_URI));
  for (const resource of resources) assert.deepEqual(resource.icons, serverInfo.icons, resource.uri);
  const legacy = { legacy:true };
  const initialized = await rpc('initialize', {
    protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{ name:'test', version:'1' },
  }, legacy);
  assert.deepEqual(initialized.result.serverInfo.icons, serverInfo.icons);
  assert.deepEqual(await names(legacy), v1);
  const cards = (await rpc('resources/list', {}, legacy)).result.resources;
  assert.equal(cards.length,23);
  assert.ok(cards.some(r => r.uri === RUN_CARD_URI));
  assert.ok(cards.some(r => r.uri === 'ui://nodex/v1/run-card.html'));
  assert.equal((await rpc('skills/list', {}, legacy)).result.skills.length,6);
  assert.deepEqual(await names({tasks:false}),v1);
  const init = async opts => (await rpc('initialize', {
    protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{ name:'test', version:'1' },
  }, opts)).result.capabilities.extensions;
  assert.ok(!(TASKS_EXTENSION in await init(legacy)));
  assert.deepEqual(Object.keys(await init({ ...legacy, catalog:'skills' })),[MCP_APPS_EXTENSION]);
});

test('missing per-request Tasks capability and invalid MCP headers cannot create work', async t => {
  const { begin, store } = fixture(t);
  const reply = await begin({}, {cap:{}});
  assert.equal(reply.error.code,-32021);
  assert.deepEqual(reply.error.data.requiredCapabilities,extension);
  assert.equal((await begin({}, { name:'run_playbook' })).error.code,-32020);
  assert.ok((await begin({}, { legacy:true })).error);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM gateway_mcp_tasks').get().n,0);
});

test('investigations check both scopes, original mode, free cap and input before allocating a task', async t => {
  const { begin, mint, store } = fixture(t);
  for (const key of [null, mint(['playbooks:run']), mint(['runs:read'])]) {
    const { result } = await begin({}, {key});
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent.error.code,key ? 'INSUFFICIENT_SCOPE' : 'INVALID_GATEWAY_KEY');
  }
  assert.equal((await begin({ expectedMode:'live' })).result.structuredContent.error.code,'MODE_MISMATCH');
  for (const change of [{limit:9},{maxCostMicros:1},{idempotencyKey:''},{wallets:[]},{mode:'trader'},{extra:1}]) {
    assert.ok((await begin(change)).result.isError);
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM gateway_mcp_tasks').get().n,0);
});

test('a lost response recovers one task, only its key can inspect or cancel it and no later steps run', async t => {
  const { rpc, begin, mint, billing, calls } = fixture(t);
  const gate = Promise.withResolvers();
  billing.block = () => gate.promise;
  try {
    const { result:task } = await begin();
    assert.equal(task.resultType,'task');
    assert.equal(task.status,'working');
    const ref = { taskId:task.taskId };
    await tick();
    assert.equal((await begin()).result.taskId,ref.taskId);
    assert.equal((await begin({limit:2})).result.structuredContent.error.code,'IDEMPOTENCY_CONFLICT');
    assert.equal(calls.length,1);
    assert.equal(calls[0].step.maxCostMicros,0);
    assert.equal(calls[0].step.expectedMode,'test');
    assert.equal((await rpc('tasks/get',ref,{ cap:{} })).error.code,-32021);
    assert.equal((await rpc('tasks/get',ref,{ name:null })).error.code,-32020);
    const key = mint();
    for (const method of ['tasks/get','tasks/update','tasks/cancel']) {
      const params = method === 'tasks/update' ? {...ref, inputResponses:{}} : ref;
      assert.equal((await rpc(method,params,{key})).error.data.code,'TASK_NOT_FOUND');
    }
    for (const inputResponses of [undefined, null, [], 'invalid']) {
      assert.equal((await rpc('tasks/update',{...ref,inputResponses})).error.code,-32602);
    }
    assert.equal((await rpc('tasks/update',{ ...ref, inputResponses:{} })).result.resultType,'complete');
    assert.equal((await rpc('tasks/get',ref)).result.status,'working');
    assert.equal((await rpc('tasks/cancel',ref)).result.resultType,'complete');
    assert.equal((await rpc('tasks/get',ref)).result.status,'cancelled');
    assert.equal((await begin()).result.status,'cancelled');
  } finally { gate.resolve(); }
  await tick();
  assert.equal(calls.length,1);
});

test('revoking access between checks stops the worker and blocks polling', async t => {
  const { rpc, begin, billing, calls, revoke, store } = fixture(t);
  billing.block = () => revoke();
  const { result:{ taskId } } = await begin();
  await tick();
  assert.equal(calls.length,1);
  assert.equal((await rpc('tasks/get',{ taskId })).error.data.code,'INVALID_GATEWAY_KEY');
  const row = store.db.prepare('SELECT result_json FROM gateway_mcp_tasks WHERE id=?').get(taskId);
  assert.equal(JSON.parse(row.result_json).isError,true);
  assert.doesNotMatch(row.result_json,/cnk_|INVALID_GATEWAY_KEY/);
});

test('failed child runs yield an error report with receipt IDs and no invented totals', async t => {
  const { rpc, begin, calls } = fixture(t);
  const { result:{ taskId } } = await begin();
  await tick();
  const { result:task } = await rpc('tasks/get',{ taskId });
  assert.equal(task.status,'completed');
  assert.equal(task.result.isError,true);
  const { report } = task.result.structuredContent;
  assert.equal(report.status,'failed');
  assert.equal(report.wallets[0].receipts.length,2);
  assert.equal(report.wallets[0].comparison,undefined);
  assert.equal(new Set(calls.map(row => row.key)).size,2);
});

test('a retained summary cannot expose data after a source receipt becomes unavailable', async t => {
  const { rpc, begin, billing } = fixture(t);
  const { result:{ taskId } } = await begin();
  await tick();
  const { result:task } = await rpc('tasks/get',{ taskId });
  billing.withhold = task.result.structuredContent.report.wallets[0].receipts[1].runId;
  const response = await rpc('tasks/get',{ taskId });
  assert.equal(response.result,undefined);
  assert.equal(response.error.data.code,'TASK_RESULT_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(response),/wallets|receipts/);
  assert.equal((await begin()).result.result,undefined);
});
