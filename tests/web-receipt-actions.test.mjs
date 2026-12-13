import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { prepareTool } from '../src/registry.mjs';
import { RECEIPT_ACTIONS, mountReceiptCard, receiptMode } from '../src/web/receipt-card.js';

const mint = 'So11111111111111111111111111111111111111112';
const playbookId = 'pb.solana.token_safety';
const inputs = { playbookId, arguments: { tokenAddress: mint }, maxCostMicros: 0, idempotencyKey: 'click-1' };
function receipt(id, toolId = playbookId) {
  return {
    id, toolId, status: 'partial',
    billing: { pricingVersion: '2026-12-12-v1-free', chargedMicros: 0, priceMicros: 0, maxCostMicros: 0 },
    result: { data: { status: 'partial', playbook: { id: toolId } } },
  };
}

function host(t, options = {}, run = receipt('original', 'pb.solana.launch_triage')) {
  const replies = [];
  const contentWindow = { postMessage: message => replies.push(structuredClone(message)) };
  const frame = { contentWindow, setAttribute(k, v) { this[k] = v; }, remove() { this.removed = true; } };
  const events = new EventTarget();
  const globals = { window: globalThis.window, document: globalThis.document };
  globalThis.window = events;
  globalThis.document = { createElement: tag => { assert.equal(tag, 'iframe'); return frame; } };
  const close = mountReceiptCard({ prepend: element => assert.equal(element, frame) }, run, options);
  t.after(() => {
    close();
    for (const [key, value] of Object.entries(globals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  const send = (method, params, id, sender = {}) => {
    events.dispatchEvent(Object.assign(new Event('message'), {
      origin: 'null', source: contentWindow, data: { jsonrpc: '2.0', method, params, id }, ...sender,
    }));
  };
  const connect = () => {
    send('ui/initialize', { protocolVersion: '2026-01-26' }, 1);
    const handshake = replies.at(-1).result;
    send('ui/notifications/initialized');
    assert.deepEqual(replies.at(-1).params.structuredContent.run, run);
    return handshake;
  };
  const call = async (args = inputs, id = 2) => {
    send('tools/call', { name: 'run_playbook', arguments: args }, id);
    await setImmediate();
    return replies.at(-1);
  };
  return { send, connect, call, replies, close, frame };
}

test('dashboard P0 starters and follow-up targets are in the free V1 rate card', async () => {
  const { tools } = JSON.parse(await readFile(new URL('../config/rate-card-v1.json', import.meta.url)));
  assert.equal(Object.keys(tools).length, 28);
  assert.ok(Object.values(tools).every(price => price === 0));
  for (const id of RECEIPT_ACTIONS) assert.equal(tools[id], 0);
  assert.equal(prepareTool('pb.solana.launch_triage', { focus: 'traders5m' }).definition.name, 'Launch Triage');
  assert.equal(prepareTool('pb.solana.fee_pools', {}).definition.name, 'Find Fee-Paying Pools');
});

test('receipt mode recognizes no_data answers and distinguishes free live from sandbox', () => {
  const run = receipt('answer');
  run.status = 'complete';
  run.result.data.status = 'no_data';
  assert.equal(receiptMode(run), 'live');
  assert.equal(receiptMode({ ...run, mode: 'live' }), 'live');
  assert.equal(receiptMode({ ...run, mode: 'test' }), null);
  assert.equal(receiptMode({ ...run, id: ['answer'] }), null);
  assert.equal(receiptMode({ ...run, billing: { ...run.billing, pricingVersion: { endsWith: true } } }), null);
  assert.equal(receiptMode({ ...run, result: { ...run.result, sandbox: 0 } }), null);
  run.mode = 'test';
  run.result.sandbox = true;
  assert.equal(receiptMode(run), null);
  run.billing.pricingVersion = 'sandbox';
  assert.equal(receiptMode(run), 'test');
  assert.equal(receiptMode({ ...run, mode: 'live' }), null);
  assert.equal(receiptMode({ ...run, mode: undefined }), null);
  assert.equal(receiptMode({ ...run, billing: { ...run.billing, priceMicros: 1 } }), null);
  run.result.data.status = 'failed';
  assert.equal(receiptMode(run), null);
});

test('a live receipt can run a free follow-up and navigate only to known receipts', async t => {
  const calls = [], selected = [];
  const result = receipt('follow-up');
  const h = host(t, {
    runPlaybook: async (...args) => {
      calls.push(args);
      return { run: result, replayed: calls.length > 1, privateField: 'discard' };
    },
    onReceipt: selectedRun => selected.push(selectedRun.id),
  });
  assert.equal(h.frame.sandbox, 'allow-scripts');
  assert.equal(h.frame.src, '/run-card/frame');
  assert.deepEqual(h.connect().hostCapabilities, { serverTools: {} });
  const first = await h.call();
  assert.deepEqual(first.result.structuredContent, { run: result, replayed: false });
  assert.deepEqual(JSON.parse(first.result.content[0].text), first.result.structuredContent);
  const { idempotencyKey, ...body } = inputs;
  assert.deepEqual(calls[0].slice(0, 2), [body, idempotencyKey]);
  assert.equal((await h.call(inputs, 3)).result.structuredContent.replayed, true);
  assert.equal((await h.call({ ...inputs, arguments: {} }, 4)).error.code, -32602);
  assert.equal(calls.length, 2);
  for (const runId of ['follow-up', 'unknown', 'original']) h.send('ui/notifications/nodex-receipt', { runId });
  assert.deepEqual(selected, ['follow-up', 'original']);
});

test('landing, sandbox, historical paid and unsuccessful receipts cannot start live runs', async t => {
  const run = receipt('original');
  const cases = [
    null, { mode: 'test' }, { result: { ...run.result, sandbox: true } },
    { billing: { ...run.billing, pricingVersion: 'sandbox' } },
    { billing: { ...run.billing, chargedMicros: 500 } },
    { billing: { ...run.billing, maxCostMicros: 500 } },
    { status: 'failed' }, { result: null },
  ];
  for (const patch of cases) {
    let invoked = false;
    const h = host(t, patch ? { runPlaybook: () => { invoked = true; } } : {}, { ...run, ...patch });
    const handshake = h.connect();
    assert.deepEqual(handshake.hostCapabilities, {});
    assert.equal(handshake.hostContext.nodexReadOnly, true);
    assert.equal((await h.call()).error.code, -32601);
    assert.equal(invoked, false);
    h.close();
  }
});

test('only the connected sandbox can ask for an allowlisted, zero-cost action', async t => {
  let requests = 0;
  const h = host(t, { runPlaybook: () => { requests++; } });
  assert.equal((await h.call()).error.code, -32601);
  h.connect();
  const initial = h.replies.length;
  for (const sender of [{ source: {} }, { origin: 'https://example.test' }]) {
    h.send('tools/call', { name: 'run_playbook', arguments: inputs }, 3, sender);
  }
  h.send('tools/call', { name: 'run_playbook', arguments: inputs });
  assert.equal(h.replies.length, initial);
  h.send('tools/call', { name: 'guard_action', arguments: inputs }, 4);
  assert.equal(h.replies.at(-1).error.code, -32602);
  for (const patch of [
    { playbookId: 'pb.solana.guard' }, { playbookId: 'source.token' },
    { playbookId: 'pb.solana.what_changed', arguments: { playbookId: 'pb.solana.guard', arguments: {} } },
    { maxCostMicros: undefined }, { maxCostMicros: 1 }, { idempotencyKey: 'bad key' },
    { arguments: [] }, { arguments: { query: 'x'.repeat(32768) } }, { expectedMode: 'test' },
  ]) assert.equal((await h.call({ ...inputs, ...patch })).error.code, -32602);
  assert.equal(requests, 0);
});

test('closing a receipt cancels in-flight work and suppresses stale messages', async t => {
  const pending = Promise.withResolvers();
  let signal;
  const h = host(t, { runPlaybook: (body, key, s) => { signal = s; return pending.promise; } });
  h.connect();
  h.send('tools/call', { name: 'run_playbook', arguments: inputs }, 2);
  assert.equal((await h.call(inputs, 3)).error.code, -32000);
  const initial = h.replies.length;
  h.close();
  assert.ok(signal.aborted && h.frame.removed);
  pending.resolve({ run: receipt('late') });
  await h.call();
  assert.equal(h.replies.length, initial);
});

test('mismatched receipts and server exceptions never leak through the iframe', async t => {
  let attempt = 0;
  const h = host(t, { runPlaybook: async () => {
    if (++attempt === 1) return { run: receipt('wrong', 'pb.solana.fee_pools') };
    throw new Error('private exception');
  } });
  h.connect();
  assert.equal((await h.call()).error.code, -32000);
  assert.equal((await h.call()).error.code, -32000);
  assert.doesNotMatch(JSON.stringify(h.replies), /private exception|wrong/);
});
