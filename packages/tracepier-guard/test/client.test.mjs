import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { TracePierClient, TracePierError, TracePierGuardError, guardWallet, normalizeGuardInput, serializeTransaction } from '../src/index.mjs';
import { createTracePierPlugin } from '../src/solana-agent-kit.mjs';
import { createTracePierElizaPlugin } from '../src/elizaos.mjs';

const WALLET = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL = 'So11111111111111111111111111111111111111112';

function decisionFor(verdict) {
  return { verdict, reasons: [verdict === 'allow' ? 'No rule matched. Every signal is ok or informational.' : `Fixture ${verdict}.`], matched: [], source: 'default', policyVersion: null };
}

// Records every request and answers from a route table.
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const { pathname } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, pathname, method: init.method, headers: init.headers, body, redirect: init.redirect });
    const handler = routes[`${init.method} ${pathname}`];
    if (!handler) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'No route.' } }), { status: 404 });
    const [status, output] = await handler(body, init.headers, calls.length);
    return new Response(JSON.stringify(output), { status, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

function guardRoute(verdictFor) {
  return {
    'POST /v1/guard': (body) => {
      const verdict = verdictFor(body);
      return [200, { decision: decisionFor(verdict), run: { id: `run-${body.action}`, status: 'complete', attestation: { kid: 'k1' } }, replayed: false }];
    },
  };
}

function walletRoute(verdictFor, editRun = () => {}) {
  return {
    'POST /v1/guard': (body) => {
      const id = `run-${body.action}`;
      const decision = decisionFor(verdictFor(body));
      const finishedAt = new Date().toISOString();
      const toolId = 'pb.solana.guard';
      const quoteId = 'q1';
      const pricingVersion = 'fixture';
      const inputHash = createHash('sha256').update(JSON.stringify({ action: 'sign', transaction: body.transaction })).digest('hex');
      const run = {
        id, toolId, quoteId, status: 'complete', billing: { pricingVersion },
        result: { data: { guard: { action: 'sign' } }, decision },
        attestation: { kid: 'k1', payload: { runId: id, toolId, quoteId, status: 'complete', finishedAt, pricingVersion, inputHash } },
      };
      editRun(run);
      return [200, { decision, run, replayed: false }];
    },
    'POST /v1/attestations/verify': () => [200, { valid: true, resultMatches: true }],
  };
}

test('the client sends the key, an idempotency key, and normalized guard input', async () => {
  const { fetch, calls } = fakeFetch(guardRoute(() => 'allow'));
  const client = new TracePierClient({ apiKey: ' cnk_test ', baseUrl: 'https://tracepier.example/', fetch });
  assert.equal(client.baseUrl, 'https://tracepier.example');

  const transfer = await client.guardTransfer({ recipient: WALLET, tokenAddress: USDC, amount: '25' });
  assert.equal(transfer.decision.verdict, 'allow');
  assert.equal(calls[0].headers.authorization, 'Bearer cnk_test');
  assert.equal(calls[0].redirect, 'error');
  assert.match(calls[0].headers['idempotency-key'], /^guard-[0-9a-f-]{36}$/);
  assert.deepEqual(calls[0].body, { action: 'transfer', recipient: WALLET, tokenAddress: USDC, amount: 25, maxCostMicros: 25_000 }, 'transfer amounts are numbers and empty fields are dropped');

  await client.guardSwap({ inputMint: SOL, outputMint: USDC, amount: 1_000_000_000n, slippageBps: '50' });
  assert.deepEqual(calls[1].body, { action: 'swap', inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50, maxCostMicros: 25_000 }, 'swap amounts are raw-unit strings');

  const bytes = new Uint8Array([1, 2, 3, 4]);
  await client.guardTransaction(bytes);
  await client.guardTransaction(Buffer.from(bytes).toString('base64'));
  assert.equal(calls[2].body.transaction, 'AQIDBA==');
  assert.match(calls[2].headers['idempotency-key'], /^guard-[0-9a-f-]{36}$/);
  assert.notEqual(calls[3].headers['idempotency-key'], calls[2].headers['idempotency-key'], 'independent checks use fresh receipts');

  await client.guard({ action: 'transfer', recipient: WALLET }, { idempotencyKey: 'mine-1', maxCostMicros: 30_000 });
  assert.equal(calls[4].headers['idempotency-key'], 'mine-1');
  assert.equal(calls[4].body.maxCostMicros, 30_000);
});

test('the client requires HTTPS unless loopback HTTP is opted in', async () => {
  const apiKey = 'cnk_test';
  assert.throws(() => new TracePierClient({ apiKey, baseUrl: 'http://127.0.0.1:8787' }), TypeError);
  assert.throws(() => new TracePierClient({ apiKey, baseUrl: 'http://node.example', allowInsecureLoopback: true }), TypeError);
  assert.throws(() => new TracePierClient({ apiKey, baseUrl: 'https://user:password@node.example' }), TypeError);
  const client = new TracePierClient({ apiKey, baseUrl: 'http://127.0.0.1:8787', allowInsecureLoopback: true });
  assert.equal(client.baseUrl, 'http://127.0.0.1:8787');
  await assert.rejects(client.request('v1/guard'), TypeError);
});

test('the client serializes web3.js transactions and maps API errors', async () => {
  const legacy = { serialize: (options) => { assert.deepEqual(options, { requireAllSignatures: false, verifySignatures: false }); return new Uint8Array([9]); } };
  const versioned = { version: 0, serialize: (options) => { assert.equal(options, undefined); return new Uint8Array([8]); } };
  assert.equal(serializeTransaction(legacy), 'CQ==');
  assert.equal(serializeTransaction(versioned), 'CA==');
  assert.throws(() => serializeTransaction(42), TypeError);
  assert.equal(normalizeGuardInput({ action: 'sign', transaction: versioned }).transaction, 'CA==');
  assert.throws(() => new TracePierClient({ apiKey: '' }), TypeError);

  const { fetch } = fakeFetch({ 'POST /v1/guard': () => [409, { error: { code: 'PRICE_LIMIT_EXCEEDED', message: 'The tool price exceeds the requested limit.', details: { maxCostMicros: 25_000 } } }] });
  const client = new TracePierClient({ apiKey: 'cnk_test', fetch });
  await assert.rejects(client.guardTransfer({ recipient: WALLET }, { maxCostMicros: 1 }), (error) => error instanceof TracePierError && error.status === 409 && error.code === 'PRICE_LIMIT_EXCEEDED' && error.details.maxCostMicros === 25_000);
});

test('run quotes first, then runs with the quoted arguments', async () => {
  const { fetch, calls } = fakeFetch({
    'POST /v1/quotes': (body) => [201, { quote: { id: 'q1', toolId: body.toolId } }],
    'POST /v1/runs': (body) => [200, { run: { id: 'r1', quoteId: body.quoteId, status: 'complete' }, replayed: false }],
    'GET /v1/runs/r1': () => [200, { run: { id: 'r1' } }],
    'GET /v1/runs/r1/diff': () => [200, { diff: { changed: [] } }],
    'POST /v1/attestations/verify': (body) => [200, { valid: body.attestation.kid === 'k1', resultMatches: true }],
  });
  const client = new TracePierClient({ apiKey: 'cnk_test', fetch });
  const run = await client.run('pb.solana.token_safety', { tokenAddress: USDC }, { maxCostMicros: 12_000 });
  assert.equal(run.quoteId, 'q1');
  assert.deepEqual(calls[0].body, { toolId: 'pb.solana.token_safety', arguments: { tokenAddress: USDC }, maxCostMicros: 12_000 });
  assert.deepEqual(calls[1].body, { quoteId: 'q1', arguments: { tokenAddress: USDC } });
  assert.match(calls[1].headers['idempotency-key'], /^run-/);
  assert.equal((await client.getRun('r1')).id, 'r1');
  assert.deepEqual(await client.diff('r1'), { changed: [] });
  assert.deepEqual(await client.verifyReceipt({ kid: 'k1' }, { data: 1 }), { valid: true, resultMatches: true });
  assert.deepEqual(calls.at(-1).body, { attestation: { kid: 'k1' }, result: { data: 1 } });
});

test('guardWallet signs on allow, throws on deny, and follows onReview', async () => {
  const verdicts = { AQ: 'allow', Ag: 'deny', Aw: 'review' };
  const { fetch, calls } = fakeFetch(walletRoute((body) => verdicts[body.transaction.slice(0, 2)]));
  const client = new TracePierClient({ apiKey: 'cnk_test', fetch });
  const signed = [];
  const wallet = {
    publicKey: { toBase58: () => WALLET },
    label: 'agent wallet',
    async signTransaction(tx) { signed.push(tx); return tx; },
    async signAllTransactions(txs) { signed.push(...txs); return txs; },
    async signAndSendTransaction(tx) { signed.push(tx); return { signature: 'sig' }; },
    async signMessage(message) { return message; },
  };
  const decisions = [];
  const guarded = guardWallet(wallet, { client, onDecision: (decision) => decisions.push(decision.verdict) });
  const allow = new Uint8Array([1]);
  const deny = new Uint8Array([2]);
  const review = new Uint8Array([3]);

  assert.equal(await guarded.signTransaction(allow), allow);
  assert.deepEqual(await guarded.signAndSendTransaction(allow), { signature: 'sig' });
  await assert.rejects(guarded.signTransaction(deny), (error) => error instanceof TracePierGuardError && error.verdict === 'deny' && error.run.id === 'run-sign');
  await assert.rejects(guarded.signTransaction(review), (error) => error instanceof TracePierGuardError && error.verdict === 'review', 'review blocks by default');
  await assert.rejects(guarded.signAllTransactions([allow, deny]), TracePierGuardError);
  assert.equal(signed.length, 2, 'nothing is signed after a deny or review');
  assert.deepEqual(decisions, ['allow', 'allow', 'deny', 'review', 'allow', 'deny']);
  assert.equal(guarded.publicKey.toBase58(), WALLET, 'other wallet members pass through');
  assert.equal(guarded.label, 'agent wallet');
  assert.equal(await guarded.signMessage('hi'), 'hi', 'message signing is not a transaction and is not guarded');
  assert.equal(guarded.sendTransaction, undefined, 'missing wallet methods stay missing');

  const lenient = guardWallet(wallet, { client, onReview: 'allow' });
  assert.equal(await lenient.signTransaction(review), review);
  await assert.rejects(lenient.signTransaction(deny), TracePierGuardError, 'deny always blocks');
  let asked = 0;
  const human = guardWallet(wallet, { client, onReview: async () => (asked += 1) === 1 });
  assert.equal(await human.signTransaction(review), review);
  await assert.rejects(human.signTransaction(review), TracePierGuardError);
  assert.equal(asked, 2);
  assert.ok(calls.some(({ pathname }) => pathname === '/v1/attestations/verify'));
  assert.throws(() => guardWallet({}, { client }), TypeError);
  assert.throws(() => guardWallet(wallet, {}), TypeError);
});

test('the wallet wrapper requires current live evidence and verifies the receipt', async () => {
  const tx = new Uint8Array([1]);
  const wallet = { async signTransaction() { assert.fail('an unverified transaction must not reach the wallet'); } };
  const invalidRuns = [
    (run) => { run.mode = 'test'; },
    (run) => { run.attestation.payload.finishedAt = new Date(Date.now() - 60_000).toISOString(); },
    (run) => { run.attestation.payload.inputHash = '0'.repeat(64); },
  ];
  for (const editRun of invalidRuns) {
    const { fetch } = fakeFetch(walletRoute(() => 'allow', editRun));
    const wrapped = guardWallet(wallet, { client: new TracePierClient({ apiKey: 'cnk_test', fetch }) });
    await assert.rejects(wrapped.signTransaction(tx), TracePierGuardError);
  }
  const { fetch } = fakeFetch({
    ...walletRoute(() => 'allow'),
    'POST /v1/attestations/verify': () => [200, { valid: true, resultMatches: false }],
  });
  const wrapped = guardWallet(wallet, { client: new TracePierClient({ apiKey: 'cnk_test', fetch }) });
  await assert.rejects(wrapped.signTransaction(tx), TracePierGuardError);
});

test('the wallet wrapper checks every transaction again after async review', async () => {
  const first = new Uint8Array([1]);
  const second = new Uint8Array([2]);
  const { fetch } = fakeFetch(walletRoute(() => 'review'));
  const wallet = {
    async signTransaction() { assert.fail('a changed transaction must not reach the wallet'); },
    async signAllTransactions() { assert.fail('a changed batch must not reach the wallet'); },
  };
  const wrapped = guardWallet(wallet, {
    client: new TracePierClient({ apiKey: 'cnk_test', fetch }),
    onReview: async () => { first[0] = 9; return true; },
  });
  await assert.rejects(wrapped.signTransaction(first), TracePierGuardError);
  first[0] = 1;
  let reviews = 0;
  const batch = guardWallet(wallet, {
    client: new TracePierClient({ apiKey: 'cnk_test', fetch }),
    onReview: async () => { if (++reviews === 2) first[0] = 7; return true; },
  });
  await assert.rejects(batch.signAllTransactions([first, second]), TracePierGuardError);
});

test('the Solana Agent Kit plugin exposes guard, token safety, and wallet health', async () => {
  const { fetch, calls } = fakeFetch({
    ...guardRoute(() => 'review'),
    'POST /v1/quotes': (body) => [201, { quote: { id: `q-${body.toolId}` } }],
    'POST /v1/runs': (body) => [200, { run: { id: 'r1', quoteId: body.quoteId, attestation: null, result: { data: { riskLevel: 'low', summary: { headline: 'ok' }, signals: [] } } } }],
  });
  const plugin = createTracePierPlugin({ apiKey: 'cnk_test', fetch });
  const agent = { wallet: { publicKey: { toBase58: () => WALLET } } };
  plugin.initialize(agent);
  assert.equal(plugin.name, 'tracepier');
  assert.deepEqual(plugin.actions.map(({ name }) => name), ['TRACEPIER_GUARD', 'TRACEPIER_TOKEN_SAFETY', 'TRACEPIER_WALLET_HEALTH']);
  for (const action of plugin.actions) {
    assert.ok(action.description && action.similes.length && action.examples[0][0].input, `${action.name} has docs`);
    assert.ok(action.schema.safeParse(action.examples[0][0].input).success, `${action.name} example matches its schema`);
  }

  const guard = plugin.actions[0];
  assert.equal(guard.schema.safeParse({ action: 'transfer', recipient: 'not-an-address' }).success, false);
  const output = await guard.handler(agent, guard.schema.parse({ action: 'transfer', recipient: USDC, amount: 25 }));
  assert.equal(output.status, 'success');
  assert.equal(output.verdict, 'review');
  assert.equal(calls[0].body.sender, WALLET, 'transfers default to the agent wallet as sender');

  assert.equal((await plugin.methods.tracepierWalletHealth()).id, 'r1');
  assert.deepEqual(calls[2].body.arguments, { walletAddress: WALLET }, 'wallet health defaults to the agent wallet');
  const safety = await plugin.actions[1].handler(agent, { tokenAddress: USDC });
  assert.deepEqual({ status: safety.status, riskLevel: safety.riskLevel, runId: safety.runId }, { status: 'success', riskLevel: 'low', runId: 'r1' });

  const failing = createTracePierPlugin({ apiKey: 'cnk_test', fetch: async () => new Response('{"error":{"code":"INSUFFICIENT_BALANCE","message":"Top up."}}', { status: 402 }) });
  assert.deepEqual(await failing.actions[0].handler(agent, { action: 'sign', transaction: 'AQ==' }), { status: 'error', message: 'Top up.', code: 'INSUFFICIENT_BALANCE' });
});

test('the elizaOS plugin reads settings, validates, and returns an action result', async () => {
  const { fetch, calls } = fakeFetch(guardRoute(() => 'deny'));
  const plugin = createTracePierElizaPlugin({ fetch });
  const [action] = plugin.actions;
  assert.equal(plugin.name, 'tracepier-guard');
  assert.equal(action.name, 'TRACEPIER_GUARD');
  assert.ok(action.parameters.find(({ name }) => name === 'action').required);

  const settings = { TRACEPIER_API_KEY: 'cnk_eliza', TRACEPIER_BASE_URL: 'https://staging.tracepier.example' };
  const runtime = { getSetting: (key) => settings[key] };
  assert.equal(await action.validate({ getSetting: () => undefined }), false, 'no key, no action');
  assert.equal(await action.validate(runtime), true);

  const replies = [];
  const result = await action.handler(runtime, { content: { text: 'send it' } }, undefined, { parameters: { action: 'transfer', recipient: WALLET, amount: '5', tokenAddress: '' } }, (reply) => replies.push(reply));
  assert.equal(result.success, true);
  assert.equal(result.values.tracepierVerdict, 'deny');
  assert.equal(result.data.runId, 'run-transfer');
  assert.match(replies[0].text, /^TracePier Agent Guard: deny\./);
  assert.equal(calls[0].headers.authorization, 'Bearer cnk_eliza');
  assert.equal(calls[0].url, 'https://staging.tracepier.example/v1/guard', 'TRACEPIER_BASE_URL is honored');
  assert.deepEqual(calls[0].body, { action: 'transfer', recipient: WALLET, amount: 5, maxCostMicros: 25_000 });

  const broken = createTracePierElizaPlugin({ apiKey: 'cnk_test', fetch: async () => { throw new Error('network down'); } });
  const failed = await broken.actions[0].handler({ getSetting: () => undefined }, {}, undefined, { parameters: { action: 'sign', transaction: 'AQ==' } });
  assert.equal(failed.success, false);
  assert.equal(failed.values.tracepierVerdict, 'review', 'a failed check never reads as allow');
});

test('guard waits for a check that another request is still running', async () => {
  let calls = 0;
  const fetch = async (_url, init) => {
    calls += 1;
    const running = calls < 3;
    assert.equal(init.headers['idempotency-key'], 'same-key');
    return new Response(JSON.stringify({ decision: decisionFor(running ? 'review' : 'allow'), run: { id: 'r1', status: running ? 'running' : 'complete' }, replayed: true }), { status: running ? 202 : 200 });
  };
  const client = new TracePierClient({ apiKey: 'cnk_test', fetch, pollIntervalMs: 1 });
  const { decision, run } = await client.guardTransfer({ recipient: WALLET }, { idempotencyKey: 'same-key' });
  assert.deepEqual([calls, run.status, decision.verdict], [3, 'complete', 'allow']);
  const impatient = new TracePierClient({ apiKey: 'cnk_test', fetch: async () => new Response(JSON.stringify({ decision: decisionFor('review'), run: { id: 'r2', status: 'running' } }), { status: 202 }), pollIntervalMs: 50, timeoutMs: 20 });
  assert.equal((await impatient.guardTransfer({ recipient: WALLET })).decision.verdict, 'review', 'gives up with review, never allow');
});
