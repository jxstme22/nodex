import './helpers/skills-catalog.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createGateway } from '../src/gateway.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { createSolanaTopups } from '../src/solana-topup.mjs';

const now = '2026-12-05T18:00:00.000Z';
const merchant = 'FvJ8k8HhXp4a3zQyFMZd4FvEqcYdYE7gSZWxrEBRfBsB';
const devnetGenesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const devnetUsdc = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const memoProgram = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const signature = `${'1'.repeat(63)}2`;
const otherSignature = `${'1'.repeat(63)}3`;
const source = 'So11111111111111111111111111111111111111112';
const destination = 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn';

function setup(t) {
  let clock = new Date(now);
  let genesis = devnetGenesis;
  let signatureEntries = [];
  const transactions = new Map();
  const methods = [];
  const requests = [];
  const store = new GatewayStore(':memory:', { now: () => clock });
  t.after(() => store.close());
  const key = store.createKey({ name: 'Buyer', monthlyLimit: 500 });
  const otherKey = store.createKey({ name: 'Other buyer', monthlyLimit: 500 });
  const auth = `Bearer ${key.token}`;
  const other = `Bearer ${otherKey.token}`;
  const settings = {
    store, network: 'devnet', recipient: merchant, rpcUrl: 'https://payment-rpc.invalid/private',
    async fetchImpl(url, options) {
      assert.equal(url.hostname, 'payment-rpc.invalid');
      const request = JSON.parse(options.body);
      methods.push(request.method);
      requests.push(request);
      if (request.method === 'getGenesisHash') return Response.json({ id: request.id, result: genesis });
      if (request.method === 'getSignaturesForAddress') return Response.json({ id: request.id, result: signatureEntries });
      assert.equal(request.method, 'getTransaction');
      const [requestedSignature, { encoding, ...optionsForTransaction }] = request.params;
      assert.ok([signature, otherSignature].includes(requestedSignature));
      assert.ok(['jsonParsed', 'json'].includes(encoding));
      assert.deepEqual(optionsForTransaction, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
      return Response.json({ id: request.id, result: transactions.get(`${requestedSignature}:${encoding}`) ?? null });
    },
  };
  return {
    store, settings, key, auth, other, methods, requests,
    topups: createSolanaTopups(settings),
    setGenesis(value) { genesis = value; },
    setTransaction(value, encoding = 'jsonParsed', proofSignature = signature) { transactions.set(`${proofSignature}:${encoding}`, value); },
    setSignatures(value) { signatureEntries = value; },
    advance(seconds) { clock = new Date(clock.getTime() + seconds * 1000); },
  };
}

function payment(topup) {
  const balance = (amount) => ({ accountIndex: 1, mint: devnetUsdc, owner: merchant, programId: tokenProgram, uiTokenAmount: { amount, decimals: 6 } });
  return {
    blockTime: Date.parse(topup.createdAt) / 1000 + 5,
    meta: { err: null, preTokenBalances: [balance('500000')], postTokenBalances: [balance(String(500_000 + topup.amountMicros))] },
    transaction: { signatures: [signature], message: {
      accountKeys: [{ pubkey: source, writable: true }, { pubkey: destination, writable: true }],
      instructions: [
        { programId: memoProgram, parsed: topup.memo },
        { programId: tokenProgram, parsed: { type: 'transferChecked', info: {
          source, destination, mint: devnetUsdc, tokenAmount: { amount: String(topup.amountMicros), decimals: 6 },
        } } },
      ],
    } },
  };
}

function referencedPayment(topup) {
  const parsed = payment(topup);
  const { message } = parsed.transaction;
  message.accountKeys.push(
    { pubkey: devnetUsdc, signer: false, writable: false },
    { pubkey: merchant, signer: true, writable: true },
    { pubkey: tokenProgram, signer: false, writable: false },
    { pubkey: topup.reference, signer: false, writable: false },
    { pubkey: memoProgram, signer: false, writable: false },
  );
  const raw = {
    blockTime: parsed.blockTime,
    meta: { err: null },
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: message.accountKeys.map(({ pubkey }) => pubkey),
        instructions: [
          { programIdIndex: 6, accounts: [] },
          { programIdIndex: 4, accounts: [0, 2, 1, 3, 5] },
        ],
      },
    },
  };
  return { parsed, raw };
}

test('a settled USDC top-up credits only its buyer and credits a concurrent retry once', async (t) => {
  const { key, auth, other, topups, store, setTransaction, advance, methods } = setup(t);
  const topup = await topups.create(auth, { amountMicros: 2_123_450 });
  assert.equal(topup.amountUsdc, '2.12345');
  assert.equal(topup.network, 'devnet');
  assert.equal(new URL(topup.paymentUrl).searchParams.get('memo'), topup.memo);
  assert.equal(new URL(topup.paymentUrl).searchParams.get('spl-token'), devnetUsdc);
  assert.equal(new URL(topup.paymentUrl).searchParams.get('reference'), topup.reference);
  assert.equal(store.getBalance(key.id).availableMicros, 0);
  assert.deepEqual(topups.list(other), []);
  await assert.rejects(topups.confirm(other, topup.id, { signature }), { code: 'TOPUP_NOT_FOUND' });
  await assert.rejects(topups.confirm(auth, topup.id, { signature }), { code: 'TOPUP_NOT_FINALIZED' });

  setTransaction(payment(topup));
  advance(30 * 60 + 1);
  assert.equal(topups.list(auth)[0].state, 'expired');
  assert.equal(topups.list(auth)[0].paymentUrl, undefined);
  const results = await Promise.all([topups.confirm(auth, topup.id, { signature }), topups.confirm(auth, topup.id, { signature })]);
  assert.equal(results.filter(({ applied }) => applied).length, 1);
  assert.equal(results[0].topup.state, 'funded');
  assert.equal(store.getBalance(key.id).availableMicros, topup.amountMicros);
  assert.ok(methods.includes('getTransaction'));

  const toolId = 'cn.solana.batch_prices';
  const gateway = createGateway({
    store,
    access: { coingecko: { enabled: true, configured: true } },
    client: { get: async () => ({ data: { data: { attributes: { token_prices: { [source]: '85.12' } } } } }) },
  });
  const billing = createPayPerUse({ store, gateway, rateCard: parseRateCard(JSON.stringify({ version: 'test', tools: { [toolId]: 2_000 } })) });
  const args = { tokenAddresses: [source] };
  const quote = billing.quote(auth, { toolId, arguments: args, maxCostMicros: 2_000 });
  const request = { quoteId: quote.id, arguments: args };
  const result = await billing.run(auth, 'first-data-purchase', request);
  assert.equal(result.run.status, 'complete');
  assert.equal(result.run.usage.attemptedProviderCalls, 1);
  assert.equal(result.run.billing.chargedMicros, 2_000);
  assert.equal((await billing.run(auth, 'first-data-purchase', request)).replayed, true);
  assert.equal(store.getBalance(key.id).availableMicros, topup.amountMicros - 2_000);
});

test('Solana Pay uses a private QR and settles finalized referenced payments once', async (t) => {
  const { auth, key, other, topups, store, methods, requests, advance, setSignatures, setTransaction } = setup(t);
  const topup = await topups.create(auth, { amountMicros: 1_000_000 });
  assert.match(topup.reference, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.equal(topups.list(auth)[0].reference, topup.reference);
  await assert.rejects(topups.qr(other, topup.id), { code: 'TOPUP_NOT_FOUND' });
  await assert.rejects(topups.check(other, topup.id), { code: 'TOPUP_NOT_FOUND' });
  const qr = await topups.qr(auth, topup.id);
  assert.deepEqual([...qr.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

  const initial = await topups.check(auth, topup.id);
  assert.equal(initial.topup.state, 'pending');
  assert.equal(initial.retryAfterSeconds, 10);
  assert.equal(initial.balance.availableMicros, 0);
  assert.deepEqual(requests.at(-1).params, [topup.reference, { commitment: 'finalized', limit: 6 }]);
  await topups.check(auth, topup.id);
  assert.deepEqual(methods, ['getGenesisHash', 'getSignaturesForAddress']);

  const { parsed, raw } = referencedPayment(topup);
  setSignatures([{ signature: otherSignature, err: null }, { signature, err: null }]);
  setTransaction(parsed);
  setTransaction(raw, 'json');
  advance(10);
  const outcomes = await Promise.all([topups.check(auth, topup.id), topups.check(auth, topup.id)]);
  assert.equal(outcomes.filter(({ applied }) => applied).length, 1);
  assert.ok(outcomes.every(({ topup }) => topup.state === 'funded'));
  assert.equal(store.getBalance(key.id).availableMicros, 1_000_000);
  assert.equal(methods.filter((method) => method === 'getSignaturesForAddress').length, 2);
  const settled = await topups.check(auth, topup.id);
  assert.equal(settled.applied, false);
  assert.equal(settled.topup.signature, signature);
  assert.equal(methods.filter((method) => method === 'getSignaturesForAddress').length, 2);
  await assert.rejects(topups.qr(auth, topup.id), { code: 'TOPUP_CHECKOUT_CLOSED' });
});

test('automatic reconciliation requires a read-only reference on the actual payment transfer', async (t) => {
  const { auth, key, topups, store, advance, setSignatures, setTransaction } = setup(t);
  const topup = await topups.create(auth, { amountMicros: 1_000_000 });
  setSignatures([{ signature, err: null }]);
  const mutations = [
    ({ parsed }) => { parsed.transaction.message.accountKeys[5].writable = true; },
    ({ parsed }) => { parsed.transaction.message.accountKeys[5].signer = true; },
    ({ raw }) => {
      raw.transaction.message.instructions[0].accounts.push(5);
      raw.transaction.message.instructions[1].accounts.pop();
    },
    ({ raw }) => { raw.transaction.message.accountKeys[5] = memoProgram; },
    ({ parsed }) => { parsed.transaction.message.instructions[0].parsed = 'another memo'; },
  ];
  for (const mutate of mutations) {
    const proof = referencedPayment(topup);
    mutate(proof);
    setTransaction(proof.parsed);
    setTransaction(proof.raw, 'json');
    const result = await topups.check(auth, topup.id);
    assert.equal(result.applied, false);
    assert.equal(result.topup.state, 'pending');
    advance(10);
  }
  assert.equal(store.getBalance(key.id).availableMicros, 0);

  // Recover transfers made by wallets that support the exact memo and amount but omit a reference.
  setTransaction(payment(topup));
  const settled = await topups.confirm(auth, topup.id, { signature });
  assert.equal(settled.applied, true);
  assert.equal(settled.topup.state, 'funded');
});

test('invalid payment proof cannot credit a balance', async (t) => {
  const { auth, key, topups, store, setTransaction } = setup(t);
  const topup = await topups.create(auth, { amountMicros: 1_000_000 });
  const mutations = [
    (tx) => { tx.meta.err = 'failed'; },
    (tx) => { tx.transaction.message.instructions[0].parsed = 'another memo'; },
    (tx) => { tx.meta.postTokenBalances[0].mint = source; },
    (tx) => { tx.meta.postTokenBalances[0].owner = source; },
    (tx) => { tx.meta.postTokenBalances[0].uiTokenAmount.amount = '1000000'; },
    (tx) => { tx.blockTime = Date.parse(topup.expiresAt) / 1000; },
  ];
  for (const mutate of mutations) {
    const tx = payment(topup);
    mutate(tx);
    setTransaction(tx);
    await assert.rejects(topups.confirm(auth, topup.id, { signature }), { code: 'TOPUP_PROOF_MISMATCH' });
  }
  assert.equal(store.getBalance(key.id).availableMicros, 0);
  assert.equal(topups.list(auth)[0].state, 'pending');
});

test('funding rejects the wrong Solana network and keeps devnet separate from mainnet', async (t) => {
  const { auth, topups, settings, setGenesis } = setup(t);
  setGenesis('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
  await assert.rejects(topups.create(auth, { amountMicros: 1_000_000 }), { code: 'TOPUP_NETWORK_MISMATCH' });
  assert.deepEqual(topups.list(auth), []);
  assert.throws(() => createSolanaTopups({ ...settings, network: 'mainnet-beta' }), /separate gateway database/);
  setGenesis(devnetGenesis);
  await assert.rejects(topups.create(auth, { amountMicros: 50_000 }), { code: 'INVALID_ARGUMENT' });
  assert.ok((await topups.create(auth, { amountMicros: 1_000_000 })).id);
});
