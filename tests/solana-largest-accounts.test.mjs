import assert from 'node:assert/strict';
import test from 'node:test';
import { SolanaClient } from '../src/solana-client.mjs';

const MINT = 'So11111111111111111111111111111111111111112';
const RPC_URL = 'https://rpc.example.net/private-rpc?token=private-credential';
const ACCOUNT_A = 'FYjHNoFtSQ5uijKrZFyYAxvEr87hsKXkXcxkcmkBAf4r';
const ACCOUNT_B = 'BnsywxTcaYeNUtzrPxQUvzAWxfzZe3ZLUJ4wMMuLESnu';

function account(address, amount, decimals = 9) {
  return { address, amount, decimals, uiAmount: 1, uiAmountString: '1' };
}

function fixtureClient(value, slot = 8123) {
  return new SolanaClient({ rpcUrl: RPC_URL, fetchImpl: async (url, options) => {
    assert.equal(url, RPC_URL);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    const { id, ...request } = JSON.parse(options.body);
    assert.deepEqual(request, { jsonrpc: '2.0', method: 'getTokenLargestAccounts', params: [MINT, { commitment: 'finalized' }] });
    return Response.json({ jsonrpc: '2.0', id, result: { context: { slot }, value } });
  } });
}

test('largest accounts preserves exact uint64 amounts, finalized slot and public provenance', async () => {
  const ascending = [account(ACCOUNT_A, '18446744073709551614'), account(ACCOUNT_B, '18446744073709551615')];
  const result = await fixtureClient(ascending).getLargestAccounts(MINT);
  assert.deepEqual(result.data, {
    address: MINT,
    slot: 8123,
    accounts: [
      { address: ACCOUNT_B, amountRaw: '18446744073709551615', decimals: 9 },
      { address: ACCOUNT_A, amountRaw: '18446744073709551614', decimals: 9 },
    ],
  });
  assert.equal(result.meta.provider, 'solana');
  assert.equal(result.meta.upstreamStatus, 200);
  assert.equal(result.meta.sourceUrl, `https://explorer.solana.com/address/${MINT}`);
  assert.doesNotMatch(JSON.stringify(result), /private-rpc|private-credential/);
});

test('largest accounts distinguishes zero rows from malformed account records', async () => {
  assert.deepEqual((await fixtureClient([]).getLargestAccounts(MINT)).data.accounts, []);
  const malformed = [
    [account(ACCOUNT_A, '18446744073709551616')],
    [account(ACCOUNT_A, '1', 256)],
    [account(ACCOUNT_A, '1'), account(ACCOUNT_A, '1')],
    [account('bad address', '1')],
    null,
  ];
  for (const rows of malformed) {
    await assert.rejects(fixtureClient(rows).getLargestAccounts(MINT), { code: 'SOLANA_RPC_INVALID_RESPONSE', status: 502 });
  }
  await assert.rejects(fixtureClient([], -1).getLargestAccounts(MINT), { code: 'SOLANA_RPC_INVALID_RESPONSE', status: 502 });
});

test('largest accounts suppresses upstream RPC error details and exposes rate limits', async () => {
  const errorClient = new SolanaClient({ rpcUrl: RPC_URL, fetchImpl: async (_url, options) => {
    const { id } = JSON.parse(options.body);
    return Response.json({ jsonrpc: '2.0', id, error: { message: RPC_URL } });
  } });
  await assert.rejects(errorClient.getLargestAccounts(MINT), (error) => {
    assert.equal(error.code, 'SOLANA_RPC_REQUEST_FAILED');
    assert.equal(error.details.sourceUrl, `https://explorer.solana.com/address/${MINT}`);
    assert.doesNotMatch(error.message + JSON.stringify(error), /private-rpc|private-credential/);
    return true;
  });
  const limited = new SolanaClient({ rpcUrl: RPC_URL, fetchImpl: async () => new Response('', { status: 429 }) });
  await assert.rejects(limited.getLargestAccounts(MINT), { code: 'SOLANA_RPC_RATE_LIMITED', status: 429 });
});
