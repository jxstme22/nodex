import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, sha256Hex } from '../src/canonical.mjs';
import { actionPrompt, actionRequest, canCall, createChain, isAddress, relatedActions } from '../src/widget-actions.mjs';

const launch = 'pb.solana.launch_triage';
const check = 'pb.solana.token_safety';
const diff = 'pb.solana.what_changed';
const mint = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const args = { tokenAddress: mint };

function result(id, toolId = check, input = args, mode = 'test') {
  const status = 'complete';
  const pricingVersion = mode === 'test' ? 'sandbox' : '2026-12-12-v1-free';
  const payload = { status, runId: id, toolId, pricingVersion, chargedMicros: 0, inputHash: sha256Hex(canonicalJson(input)) };
  return { run: {
    id, mode, toolId, status, attestation: { payload },
    billing: { pricingVersion, priceMicros: 0, maxCostMicros: 0, chargedMicros: 0 },
    result: { sandbox: mode === 'test', data: { status, playbook: { id: toolId } } },
  } };
}
function setup(invoke, changed = () => {}) {
  let nextId = 0;
  const chain = createChain({ invoke, changed, unpack: value => value, uuid: () => 'key-' + ++nextId });
  chain.reset(result('initial', launch, {}));
  return chain;
}

test('actions use 32-byte addresses and the right wallet, mint and batch roles', () => {
  for (const value of [undefined, {}, '0'.repeat(32), '1'.repeat(31), '1'.repeat(33), 'z'.repeat(44), mint + ' ']) {
    assert.equal(isAddress(value), false);
  }
  const wallet = '1'.repeat(32);
  const subject = { walletAddress: wallet, tokenAddress: mint };
  assert.deepEqual(relatedActions('pb.solana.wallet_health', { subject })[0].slice(1), ['pb.solana.lp_session', { wallet }]);
  assert.deepEqual(relatedActions('pb.solana.replay_trade', { subject: { ...subject, mode:'lp' } }), []);
  const batch = relatedActions('pb.solana.token_safety_batch', { subject:{tokenAddresses: [mint, 'invalid']} });
  assert.equal(batch.length, 1);
  assert.deepEqual(batch[0].slice(1), [check, args]);
  assert.deepEqual(relatedActions('pb.solana.pool_move_explain', { subject:{poolAddress:wallet} }), []);
  const pool = relatedActions('pb.solana.pool_move_explain', { summary:{pool:{baseTokenAddress:mint}} });
  assert.deepEqual(pool[0].slice(1), [check, args]);
  assert.deepEqual(relatedActions('pb.solana.yield_check', {subject:{assetAddress:mint}})[0].slice(1),
    ['pb.solana.price_sanity', args]);
});

test('only allowlisted free research requests are sent or prepared for copy', async () => {
  for (const caps of [undefined, {}, { serverTools: true }, { serverTools: [] }]) assert.equal(canCall(caps), false);
  assert.equal(canCall({ serverTools: {} }), true);
  for (const id of ['pb.solana.guard', 'transfer', diff, 'pb.solana.tx_preflight']) {
    assert.equal(actionRequest(diff, { playbookId:id, arguments:args }, 'key'), null);
  }
  assert.equal(actionRequest(diff, { playbookId:check, arguments:{format:'full'} }, 'key'), null);
  assert.equal(actionRequest(check, args, ''), null);
  const chain = setup(() => assert.fail('should not run'));
  assert.equal(chain.prepare('pb.solana.guard', {}), null);
  const req = chain.prepare(diff, { playbookId:check, arguments:args });
  assert.equal(req.arguments.maxCostMicros, 0);
  assert.equal(req.name, 'run_playbook');
  const prompt = actionPrompt(req, 'test');
  assert.match(prompt, /test sandbox only.*expectedMode to "test".*maxCostMicros to 0/);
  assert.ok(prompt.includes(req.arguments.idempotencyKey));
  await chain.execute({ ...req, name: 'guard_action' });
  await chain.execute({ ...req, arguments: { ...req.arguments, maxCostMicros: 1 } });
  chain.current.run.billing.priceMicros = 1;
  assert.equal(chain.prepare(check, args), null);
  await chain.execute(req);
  assert.equal(chain.depth, 1);
});

test('a pending check is single-flight and cannot replace a new host result', async () => {
  const pending = Promise.withResolvers();
  let count = 0;
  const chain = setup(req => {
    assert.equal(req.arguments.expectedMode, 'test');
    count++;
    return pending.promise;
  }, () => assert.fail('unexpected render'));
  const call = chain.prepare(check, args);
  const first = chain.execute(call);
  assert.equal(chain.busy, true);
  assert.equal(chain.prepare(launch, {}), null);
  await chain.execute(call);
  assert.equal(count, 1);
  chain.reset(result('replacement', launch, {}));
  pending.resolve(result('stale'));
  await first;
  assert.equal(chain.busy, false);
  assert.equal(chain.current.run.id, 'replacement');
});

test('timeouts preserve just the unresolved key across another successful check and Back', async () => {
  let attempt = 0;
  const chain = setup(req => {
    if (++attempt === 1) throw new Error('timeout');
    return result('run-' + attempt, req.arguments.playbookId, req.arguments.arguments);
  });
  chain.current.controls = { selection: mint };
  const original = chain.prepare(check, args);
  await assert.rejects(chain.execute(original), /timeout/);
  assert.equal(chain.busy, false);
  assert.notEqual(chain.prepare(check, { tokenAddress:'1'.repeat(32) }).arguments.idempotencyKey, original.arguments.idempotencyKey);
  await chain.execute(chain.prepare(launch, {}));
  chain.back();
  assert.deepEqual(chain.current.controls, { selection: mint });
  assert.deepEqual(chain.prepare(check, args), original);
  await chain.execute(chain.prepare(check, args));
  chain.back();
  assert.notEqual(chain.prepare(check, args).arguments.idempotencyKey, original.arguments.idempotencyKey);
  assert.equal(attempt, 3);
});

test('mismatched receipts and tool errors leave the previous result in place', async () => {
  const wrongAttestation = result('other');
  wrongAttestation.run.attestation.payload.runId = 'unrelated';
  const otherMode = result('live', check, args, 'live');
  const wrongPrice = result('charged');
  wrongPrice.run.billing.chargedMicros = 1;
  const responses = [
    wrongAttestation, otherMode, wrongPrice, result('id', launch, {}), result('initial'), result('id', check, {}),
  ];
  const chain = setup(() => responses.shift() ?? { isError:true, error:{code:'MODE_MISMATCH'} });
  while (responses.length) {
    await assert.rejects(chain.execute(chain.prepare(check, args)), { cause:'INVALID_RECEIPT' });
    assert.equal(chain.depth, 1);
    assert.equal(chain.busy, false);
  }
  await assert.rejects(chain.execute(chain.prepare(check, args)), { cause:'MODE_MISMATCH' });
  assert.equal(chain.current.run.id, 'initial');
});

test('a render failure restores the previous card and allows an idempotent retry', async () => {
  const calls = [];
  const chain = setup(() => result('new'), entry => {
    calls.push(entry.run.id);
    if (calls.length === 1) throw new Error('render failure');
  });
  const req = chain.prepare(check, args);
  await assert.rejects(chain.execute(req), /render failure/);
  assert.equal(chain.current.run.id, 'initial');
  assert.deepEqual(chain.prepare(check, args), req);
  await chain.execute(req);
  assert.deepEqual(calls, ['new', 'initial', 'new']);
});

test('history is bounded and Start over restores the first receipt without calling again', async () => {
  let count = 0;
  const chain = setup(() => result('run-' + ++count));
  for (let i=0; i<15; i++) await chain.execute(chain.prepare(check, args));
  assert.equal(chain.depth, 12);
  chain.back();
  assert.equal(chain.current.run.id, 'run-14');
  chain.back(true);
  assert.equal(chain.current.run.id, 'initial');
  assert.equal(chain.depth, 1);
  assert.equal(count, 15);
});
