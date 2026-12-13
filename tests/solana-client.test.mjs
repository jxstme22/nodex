import assert from 'node:assert/strict';
import test from 'node:test';
import { SolanaClient } from '../src/solana-client.mjs';

const RPC_URL = 'https://rpc.example.net/private-url-token?client=private-query-key';
const MINT = 'So11111111111111111111111111111111111111112';
const EXPLORER_URL = `https://explorer.solana.com/address/${MINT}`;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const AUTHORITY = '11111111111111111111111111111111';

function account({ owner = TOKEN_PROGRAM, program = 'spl-token', type = 'mint', supply = '18446744073709551615', mintAuthority = null, freezeAuthority = AUTHORITY, extensions } = {}) {
  return {
    owner,
    executable: false,
    data: { program, parsed: { type, info: { supply, decimals: 9, mintAuthority, freezeAuthority, isInitialized: true, ...(extensions && { extensions }) } } },
  };
}

function fixtureClient(value) {
  return new SolanaClient({
    rpcUrl: RPC_URL,
    fetchImpl: async (_url, { body }) => Response.json({
      jsonrpc: '2.0', id: JSON.parse(body).id, result: { context: { slot: 42 }, value },
    }),
  });
}

test('mint lookup requests finalized Solana account data and preserves exact raw supply', async () => {
  const client = new SolanaClient({
    rpcUrl: RPC_URL,
    fetchImpl: async (url, options) => {
      const request = JSON.parse(options.body);
      assert.equal(url, RPC_URL);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['content-type'], 'application/json');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(request, {
        jsonrpc: '2.0',
        id: request.id,
        method: 'getAccountInfo',
        params: [MINT, { encoding: 'jsonParsed', commitment: 'finalized' }],
      });
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { context: { slot: 42 }, value: account() } });
    },
  });
  const result = await client.getMint(MINT);
  assert.deepEqual(result.data, {
    address: MINT,
    supplyRaw: '18446744073709551615',
    decimals: 9,
    mintAuthority: null,
    freezeAuthority: AUTHORITY,
    program: TOKEN_PROGRAM,
    slot: 42,
    extensions: [],
  });
  assert.equal(result.meta.provider, 'solana');
  assert.equal(result.meta.sourceUrl, EXPLORER_URL);
  assert.equal(result.meta.upstreamStatus, 200);
  assert.doesNotMatch(JSON.stringify(result), /private-url-token|private-query-key/);
});

test('mint lookup accepts Token-2022 and keeps both authority values', async () => {
  const client = fixtureClient(account({
    owner: TOKEN_2022_PROGRAM, program: 'spl-token-2022', supply: '0', mintAuthority: AUTHORITY, freezeAuthority: null,
  }));
  const { data } = await client.getMint(MINT);
  assert.equal(data.program, TOKEN_2022_PROGRAM);
  assert.equal(data.supplyRaw, '0');
  assert.equal(data.mintAuthority, AUTHORITY);
  assert.equal(data.freezeAuthority, null);
});

test('mint lookup distinguishes nonexistent accounts from non-mint accounts', async () => {
  await assert.rejects(fixtureClient(null).getMint(MINT), { code: 'SOLANA_ACCOUNT_NOT_FOUND', status: 404 });
  await assert.rejects(fixtureClient(account({ type: 'account' })).getMint(MINT), { code: 'SOLANA_ACCOUNT_NOT_MINT', status: 422 });
  await assert.rejects(fixtureClient(account({ owner: AUTHORITY })).getMint(MINT), { code: 'SOLANA_ACCOUNT_NOT_MINT', status: 422 });
});

test('mint lookup refuses to treat a missing authority field as disabled', async () => {
  const incomplete = account();
  delete incomplete.data.parsed.info.freezeAuthority;
  await assert.rejects(fixtureClient(incomplete).getMint(MINT), { code: 'SOLANA_RPC_INVALID_RESPONSE', status: 502 });
  await assert.rejects(fixtureClient(account({ supply: '18446744073709551616' })).getMint(MINT), { code: 'SOLANA_RPC_INVALID_RESPONSE', status: 502 });
});

test('JSON-RPC errors identify the public source without echoing private RPC details', async () => {
  const client = new SolanaClient({
    rpcUrl: RPC_URL,
    fetchImpl: async (_url, { body }) => Response.json({
      jsonrpc: '2.0', id: JSON.parse(body).id, error: { code: -32603, message: `private request to ${RPC_URL}` },
    }),
  });
  await assert.rejects(client.getMint(MINT), (error) => {
    assert.equal(error.code, 'SOLANA_RPC_REQUEST_FAILED');
    assert.equal(error.details.sourceUrl, EXPLORER_URL);
    assert.doesNotMatch(error.message + JSON.stringify(error), /private request|private-url-token|private-query-key/);
    return true;
  });
});

test('mint lookup reports missing provider configuration without making a request', async () => {
  const client = new SolanaClient();
  await assert.rejects(client.getMint(MINT), { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
});

test('mint lookup keeps the Token-2022 extensions that change holder risk', async () => {
  const DELEGATE = 'Dfh5DzRgSvvCFDoYc2ciTkMrbDfRKybA4SoFbPmApump';
  const client = fixtureClient(account({
    owner: TOKEN_2022_PROGRAM, program: 'spl-token-2022', extensions: [
      { extension: 'transferFeeConfig', state: { newerTransferFee: { epoch: 9, maximumFee: 1, transferFeeBasisPoints: 250 }, olderTransferFee: { transferFeeBasisPoints: 0 }, transferFeeConfigAuthority: DELEGATE } },
      { extension: 'permanentDelegate', state: { delegate: DELEGATE } },
      { extension: 'transferHook', state: { programId: DELEGATE, authority: null } },
      { extension: 'defaultAccountState', state: { accountState: 'frozen' } },
      { extension: 'metadataPointer', state: { authority: DELEGATE } },
      { extension: 'pausableConfig', state: { paused: true, authority: 'not a key' } },
      { nonsense: true },
    ],
  }));
  const { data } = await client.getMint(MINT);
  assert.deepEqual(data.extensions, [
    { type: 'transferFeeConfig', feeBps: 250, previousFeeBps: 0, authority: DELEGATE },
    { type: 'permanentDelegate', delegate: DELEGATE },
    { type: 'transferHook', programId: DELEGATE, authority: null },
    { type: 'defaultAccountState', accountState: 'frozen' },
    { type: 'metadataPointer' },
    { type: 'pausableConfig', paused: true, authority: null },
  ]);
});

test('multi-account, token-account, epoch, and simulation reads use bounded confirmed requests', async () => {
  const OWNER = 'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ';
  const ATA = '8yoigZfzZ1nNaadumY9uPVD118225UYHTDpmjpr2nrSa';
  const requests = [];
  const results = {
    getMultipleAccounts: { context: { slot: 42 }, value: [{ owner: TOKEN_PROGRAM, executable: false, lamports: 5, data: [Buffer.from([1, 2, 3]).toString('base64'), 'base64'] }, null] },
    getTokenAccountsByOwner: { context: { slot: 42 }, value: [{ pubkey: ATA, account: { lamports: 2039280, data: { parsed: { info: { mint: MINT, owner: OWNER, state: 'initialized', tokenAmount: { amount: '7', decimals: 9 }, delegate: OWNER, delegatedAmount: { amount: '2' } } } } } }] },
    getEpochInfo: { epoch: 1107, slotIndex: 5, slotsInEpoch: 432000, absoluteSlot: 478643454 },
    simulateTransaction: { context: { slot: 43 }, value: { err: null, logs: ['a'.repeat(400)], unitsConsumed: 1200, accounts: [{ owner: TOKEN_PROGRAM, lamports: 9, data: ['AQI=', 'base64'] }] } },
  };
  const client = new SolanaClient({
    rpcUrl: RPC_URL,
    fetchImpl: async (_url, { body }) => {
      const request = JSON.parse(body);
      requests.push(request);
      return Response.json({ jsonrpc: '2.0', id: request.id, result: results[request.method] });
    },
  });
  const { data: many } = await client.getAccounts([ATA, OWNER], { length: 3 });
  assert.deepEqual([many.accounts[0].exists, [...many.accounts[0].data], many.accounts[1].exists], [true, [1, 2, 3], false]);
  assert.deepEqual(requests[0].params[1], { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 3 } });
  const { data: tokens } = await client.getTokenAccountsByOwner(OWNER, TOKEN_PROGRAM);
  assert.deepEqual([tokens.accounts[0].amountRaw, tokens.accounts[0].delegate, tokens.accounts[0].delegatedAmountRaw], ['7', OWNER, '2']);
  const { data: epoch } = await client.getEpochInfo();
  assert.equal(epoch.epoch, 1107);
  const { data: simulation } = await client.simulateTransaction('AQID', { accounts: [ATA] });
  assert.equal(simulation.logs[0].length, 300);
  assert.deepEqual([...simulation.accounts[0].data], [1, 2]);
  assert.deepEqual(requests.at(-1).params[1], { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed', accounts: { encoding: 'base64', addresses: [ATA] } });
  await assert.rejects(client.getAccounts([ATA, ATA]), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(client.getTokenAccountsByOwner(OWNER, OWNER), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(client.simulateTransaction('not base64!'), { code: 'INVALID_ARGUMENT' });
});

test('finalized history enforces count, order, deduplication and transaction identity', async () => {
  const signature = '5'.repeat(87);
  const before = '4'.repeat(88);
  const row = { signature, slot: 209, err: null, confirmationStatus: 'finalized' };
  const tx = { slot:209, transaction:{ signatures:[signature], message:{ accountKeys:[MINT], instructions:[] } },
    meta:{ err:null, fee:5000, preBalances:[5000], postBalances:[0] } };
  let result;
  let sent;
  const client = new SolanaClient({ rpcUrl: RPC_URL, fetchImpl: async (_, options) => {
    sent = JSON.parse(options.body);
    return Response.json({ jsonrpc:'2.0', id:sent.id, result });
  } });
  await assert.rejects(client.getSignaturesForAddress(MINT,{limit:51}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(client.getSignaturesForAddress(MINT,{before:'x'}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(client.getTransaction('untrusted'),{code:'INVALID_ARGUMENT'});
  assert.equal(sent, undefined);
  result = [row];
  assert.deepEqual((await client.getSignaturesForAddress(MINT,{before,limit:1})).data, result);
  assert.deepEqual(sent.params, [MINT,{before,limit:1,commitment:'finalized'}]);
  for (result of [[row,row], [row,{...row,slot:210,signature:before}], [{...row,confirmationStatus:'processed'}], null]) {
    await assert.rejects(client.getSignaturesForAddress(MINT),{code:'SOLANA_RPC_INVALID_RESPONSE'});
  }
  result = tx;
  assert.deepEqual((await client.getTransaction(signature)).data, tx);
  assert.deepEqual(sent.params, [signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
  await assert.rejects(client.getTransaction(before),{code:'SOLANA_RPC_INVALID_RESPONSE'});
  result = null;
  await assert.rejects(client.getTransaction(signature),{code:'SOLANA_TRANSACTION_UNAVAILABLE'});
});
