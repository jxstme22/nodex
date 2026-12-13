import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { GatewayStore } from '../src/gateway-store.mjs';
import { AppError } from '../src/errors.mjs';
import { createMcpTasks } from '../src/mcp-tasks.mjs';

const key = { id:'workspace-private', integrationKeyId:'integration-private', mode:'test' };
const otherWorkspace = { ...key, id:'workspace-two' };
const ack = { resultType:'complete' };
const wrongOwner = { code:'TASK_NOT_FOUND', status:404 };
const tooMany = { code:'TASK_LIMIT_EXCEEDED', status:429 };
const invalid = { code:'INVALID_ARGUMENT', status:400 };

function plan(overrides) {
  return {
    idempotencyKey:'retry-private',
    input:{ wallets:['address-private'], delaySeconds:60 },
    steps:[{ toolId:'pb.solana.lp_session' }, { toolId:'pb.solana.fees_vs_hold' }],
    runStep: step => step.toolId,
    finish: values => ({ resultType:'complete', content:[{type:'text', text:values.join(' ')}], structuredContent:{ values } }),
    ...overrides,
  };
}

function make(t, options = {}) {
  let ms = Date.parse('2026-01-02T06:01:02Z');
  const store = new GatewayStore(':memory:', { now:() => new Date(ms), resultTtlSeconds:options.resultTtlSeconds });
  const tasks = createMcpTasks({ store, ...options });
  t.after(async () => { await tasks.close(); store.close(); });
  return { store, tasks, advance:delta => ms += delta };
}

test('create commits a flat durable handle before any work, reports progress and serves a terminal result', async t => {
  const { store, tasks, advance } = make(t);
  const args = [];
  const second = Promise.withResolvers();
  const request = plan({ runStep: (step, context) => {
    args.push([step,context]);
    context.signal.addEventListener('abort', () => second.resolve('aborted'), {once:true});
    return context.index === 1 ? second.promise : 'first';
  }});
  const handle = tasks.create(key, request);
  assert.equal(args.length, 0);
  assert.deepEqual(handle, {
    resultType:'task', taskId:handle.taskId, status:'working', statusMessage:'0 of 2 checks finished.',
    createdAt:'2026-01-02T06:01:02.000Z', lastUpdatedAt:'2026-01-02T06:01:02.000Z',
    ttlMs:86_400_000, pollIntervalMs:2000,
  });
  assert.deepEqual(tasks.get(key, handle.taskId), { ...handle, resultType:'complete' });
  assert.deepEqual(tasks.update(key, handle.taskId), ack);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM gateway_mcp_tasks').get().n, 1);
  advance(100);
  await tick();
  const current = tasks.get(key, handle.taskId);
  assert.equal(current.status, 'working');
  assert.equal(current.lastUpdatedAt,'2026-01-02T06:01:02.100Z');
  assert.match(current.statusMessage,/1 of 2/);
  assert.equal(args.length, 2);
  assert.notEqual(args[0][1].idempotencyKey,args[1][1].idempotencyKey);
  for (const [index, [step, ctx]] of args.entries()) {
    assert.equal(step.toolId,request.steps[index].toolId);
    assert.equal(ctx.taskId,handle.taskId);
    assert.equal(ctx.index,index);
    assert.equal(ctx.signal.aborted,false);
  }
  second.resolve('second');
  await tick();
  const complete = tasks.get(key, handle.taskId);
  assert.equal(complete.status,'completed');
  assert.equal(complete.resultType,'complete');
  assert.deepEqual(complete.result, request.finish(['first','second']));
  assert.deepEqual(tasks.cancel(key,handle.taskId),ack);
  assert.deepEqual(tasks.get(key,handle.taskId),complete);
  const row = store.db.prepare('SELECT * FROM gateway_mcp_tasks').get();
  assert.doesNotMatch(JSON.stringify(row), /-private/);
});

test('retries resolve to the original task regardless of input key order or concurrency, never launching twice', async t => {
  const { tasks } = make(t, {maxConcurrent:1});
  let calls = 0;
  const request = plan({ runStep() { calls++; return calls; } });
  const handle = tasks.create(key,request);
  const retry = { ...request, input:{delaySeconds:60,wallets:['address-private']} };
  assert.deepEqual(tasks.create(key,retry),handle);
  assert.throws(() => tasks.create(key,{...request,input:{delaySeconds:30}}),{code:'IDEMPOTENCY_CONFLICT',status:409});
  await tick();
  const replay = tasks.create(key,request);
  assert.equal(replay.taskId,handle.taskId);
  assert.equal(replay.status,'completed');
  assert.equal(replay.resultType,'task');
  assert.ok(!('result' in replay));
  await tick();
  assert.equal(calls,2);
});

test('workspace, API credential and mode each isolate read, cancel, update and idempotency', async t => {
  const { tasks } = make(t, {maxPerWorkspace:6});
  const { taskId } = tasks.create(key,plan());
  for (const other of [otherWorkspace, {...key,integrationKeyId:'key-2'}, {...key,mode:'live'}, {id:key.id}]) {
    for (const operation of ['get','cancel','update']) {
      assert.throws(() => tasks[operation](other,taskId),wrongOwner);
    }
    assert.notEqual(tasks.create(other,plan()).taskId,taskId);
  }
  assert.equal(tasks.get(key,taskId).status,'working');
  assert.throws(() => tasks.get(key,'bad'),wrongOwner);
  await tick();
  assert.equal(tasks.get(key,taskId).status,'completed');
  assert.throws(() => tasks.get(otherWorkspace,taskId),wrongOwner);
});

test('cancelling queued or running work stops new calls and discards late results', async t => {
  const { tasks } = make(t, {maxPerWorkspace:1});
  let signal, calls = 0;
  const pending = Promise.withResolvers();
  const request = plan({runStep: (_,ctx) => { signal=ctx.signal; calls++; return pending.promise; }});
  const queued = tasks.create(key,request);
  assert.deepEqual(tasks.cancel(key,queued.taskId),ack);
  await tick();
  assert.equal(calls,0);
  assert.equal(tasks.create(key,request).status,'cancelled');
  const { taskId } = tasks.create(key,{ ...request,idempotencyKey:'running' });
  await tick();
  try {
    assert.equal(calls,1);
    assert.deepEqual(tasks.cancel(key,taskId),ack);
    assert.deepEqual(tasks.cancel(key,taskId),ack);
    assert.equal(signal.aborted,true);
    assert.equal(tasks.get(key,taskId).status,'cancelled');
    assert.throws(() => tasks.create(key,plan({idempotencyKey:'other'})),tooMany);
  } finally { pending.resolve('late'); }
  await tick();
  const task = tasks.get(key,taskId);
  assert.equal(task.status,'cancelled');
  assert.ok(!('error' in task || 'result' in task));
  assert.equal(calls,1);
});

test('workspace cap spans credentials, global cap spans workspaces and plan size is bounded', async t => {
  const { tasks } = make(t, {maxConcurrent:2,maxPerWorkspace:1});
  for (const overrides of [
    {steps:[]}, {steps:new Array(11).fill({})}, {idempotencyKey:null}, {idempotencyKey:' '}, {idempotencyKey:'a'.repeat(129)},
  ]) assert.throws(() => tasks.create(key,plan(overrides)),invalid);
  tasks.create(key,plan());
  assert.throws(() => tasks.create({...key,integrationKeyId:'key-2'},plan()),tooMany);
  tasks.create(otherWorkspace,plan());
  assert.throws(() => tasks.create({...key,id:'third'},plan()),tooMany);
  await tick();
  assert.equal(tasks.create({...key,id:'third'},plan()).status,'working');
});

test('the queued plan is isolated from its caller and cancellation can still stop report assembly', async t => {
  const { tasks } = make(t);
  const completed = [];
  const pending = Promise.withResolvers();
  const request = plan({
    runStep: step => completed.push(step.toolId),
    finish: () => pending.promise,
  });
  const task = tasks.create(key,request);
  request.steps[0].toolId = 'other';
  request.steps.push(...new Array(30).fill({toolId:'extra'}));
  await tick();
  try {
    assert.deepEqual(completed,['pb.solana.lp_session','pb.solana.fees_vs_hold']);
    assert.equal(tasks.get(key,task.taskId).status,'working');
    tasks.cancel(key,task.taskId);
  } finally { pending.resolve(plan().finish(completed)); }
  await tick();
  assert.equal(tasks.get(key,task.taskId).status,'cancelled');
});

test('retained handle limits count cancelled tasks but allow a prior key to replay', async t => {
  const { tasks, advance } = make(t,{ttlMs:1000});
  for (let i = 0; i < 200; i++) {
    const task = tasks.create(key,plan({idempotencyKey:'handle-' + i}));
    tasks.cancel(key,task.taskId);
    await tick();
  }
  assert.throws(() => tasks.create(key,plan()),tooMany);
  assert.equal(tasks.create(key,plan({idempotencyKey:'handle-1'})).status,'cancelled');
  advance(1000);
  assert.equal(tasks.create(key,plan()).status,'working');
});

test('untrusted provider errors, oversized reports and credentials never reach stored task results', async t => {
  const { tasks, store } = make(t);
  const cases = [
    {runStep() { throw new Error('secret-details'); }},
    {runStep() { throw new AppError('secret-details',{code:'PRIVATE_ERROR',status:401,details:'secret-details'}); }},
    {finish: () => ({resultType:'complete',content:[{type:'text',text:'cnk_'+'x'.repeat(43)}]})},
    {finish: () => ({resultType:'complete',content:[{type:'text',text:'x'.repeat(262144)}]})},
  ];
  for (const [i,overrides] of cases.entries()) {
    const { taskId } = tasks.create(key,plan({...overrides,idempotencyKey:'error-'+i}));
    await tick();
    const task = tasks.get(key,taskId);
    if (i===0) {
      assert.equal(task.status,'failed');
      assert.equal(task.error.code,-32603);
      assert.ok(!('result' in task));
    } else {
      assert.equal(task.status,'completed');
      assert.equal(task.result.isError,true);
    }
    assert.doesNotMatch(JSON.stringify(task),/secret-details|PRIVATE_ERROR|cnk_|x{100}/);
  }
  assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM gateway_mcp_tasks').all()),/secret-details|PRIVATE_ERROR|cnk_|x{100}/);
});

test('TTL follows the shorter gateway retention, removes expired handles and forgets the retry slot', async t => {
  const { tasks, store, advance } = make(t, {ttlMs:8000,resultTtlSeconds:3});
  const first = tasks.create(key,plan());
  assert.equal(first.ttlMs,3000);
  await tick();
  advance(2999);
  assert.equal(tasks.get(key,first.taskId).status,'completed');
  advance(1);
  assert.throws(() => tasks.get(key,first.taskId),wrongOwner);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM gateway_mcp_tasks').get().n,0);
  assert.notEqual(tasks.create(key,plan()).taskId,first.taskId);
});

test('deadline sweep stops scheduling further calls and handles abandoned work without replay', async t => {
  const { tasks, advance, store } = make(t, {maxPerWorkspace:1});
  let calls = 0;
  const pending = Promise.withResolvers();
  const { taskId } = tasks.create(key,plan({ runStep: () => { calls++; return pending.promise; } }));
  await tick();
  advance(600_000);
  const recovered = createMcpTasks({store});
  try {
    const task = recovered.get(key,taskId);
    assert.equal(task.status,'failed');
    assert.equal(task.error.code,-32603);
    assert.deepEqual(recovered.update(key,taskId),ack);
    assert.equal(recovered.create(key,plan()).taskId,taskId);
    // The original worker must release capacity even if a step ignores
    // cancellation and hasn't returned. A retry still sees the failed task.
    assert.equal(tasks.create(key,plan({idempotencyKey:'fresh'})).status,'working');
    assert.equal(tasks.create(key,plan()).status,'failed');
  } finally {
    pending.resolve('old');
    await recovered.close();
  }
  await tick();
  assert.equal(calls,1);
  assert.equal(tasks.get(key,taskId).status,'failed');
});

test('without polling, the deadline aborts a stalled check and never revives its handle', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const { tasks, advance, store } = make(t, {maxPerWorkspace:1});
  let signal, calls = 0;
  const pending = Promise.withResolvers();
  const original = tasks.create(key,plan({runStep: (_,ctx) => {
    signal = ctx.signal;
    calls++;
    return pending.promise;
  }}));
  await tick();
  try {
    advance(600_000);
    t.mock.timers.tick(600_000);
    assert.equal(signal.aborted,true);
    assert.equal(store.db.prepare('SELECT status FROM gateway_mcp_tasks').get().status,'failed');
    assert.equal(tasks.create(key,plan({idempotencyKey:'next'})).status,'working');
  } finally { pending.resolve('late'); }
  await tick();
  assert.equal(calls,1);
  assert.equal(tasks.get(key,original.taskId).status,'failed');
});

test('short retention frees a stalled task and late data cannot replace a new report', async t => {
  const { tasks, advance, store } = make(t, {ttlMs:5000,maxPerWorkspace:1});
  const pending = Promise.withResolvers();
  const first = tasks.create(key,plan({runStep:() => pending.promise}));
  await tick();
  advance(5000);
  const retry = tasks.create(key,plan());
  assert.notEqual(retry.taskId,first.taskId);
  await tick();
  const result = tasks.get(key,retry.taskId).result;
  assert.ok(result);
  await tasks.close();
  pending.resolve('late');
  await tick();
  const row = store.db.prepare('SELECT id, result_json FROM gateway_mcp_tasks').get();
  assert.equal(row.id,retry.taskId);
  assert.deepEqual(JSON.parse(row.result_json),result);
});

test('on-disk results survive a restart and shutdown leaves an interrupted task in a terminal state', async t => {
  const folder = mkdtempSync(join(tmpdir(),'nodex-task-'));
  t.after(() => rmSync(folder,{force:true,recursive:true}));
  const path = join(folder,'fixture.sqlite');
  const store = new GatewayStore(path);
  const tasks = createMcpTasks({store});
  const first = tasks.create(key,plan());
  await tick();
  const second = tasks.create(key,plan({idempotencyKey:'shutdown'}));
  await tasks.close();
  store.close();
  assert.throws(() => tasks.create(key,plan()),{code:'TASKS_UNAVAILABLE'});
  const fresh = new GatewayStore(path);
  const restart = createMcpTasks({store:fresh});
  try {
    assert.equal(restart.get(key,first.taskId).status,'completed');
    assert.equal(restart.get(key,second.taskId).status,'failed');
    assert.equal(restart.create(key,plan()).taskId,first.taskId);
  } finally {
    await restart.close();
    fresh.close();
  }
});
