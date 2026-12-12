import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { AUTHORITY_ROUTE_TOOLS } from '../src/tools/authority-route.mjs';

const [tool] = AUTHORITY_ROUTE_TOOLS;
const MINT = 'So11111111111111111111111111111111111111112';
const AUTHORITY = '11111111111111111111111111111111';
const FINALIZED_META = { requestId: 'finalized-id', fetchedAt: '2026-12-05T23:00:05.000Z', upstreamStatus: 200 };
const REPORTED_META = { requestId: 'reported-id', fetchedAt: '2026-12-05T23:00:06.000Z', upstreamStatus: 200 };

function mockedClient({ rpcError, reportedError, rpc = {}, reported = {} } = {}) {
  const calls = [];
  const client = {
    solana: {
      async getMint(address, options) {
        calls.push('solana');
        assert.equal(address, MINT);
        assert.deepEqual(options, { toolId: tool.id });
        if (rpcError) throw rpcError;
        return { data: { address: MINT, slot: 73, mintAuthority: AUTHORITY, freezeAuthority: null, ...rpc }, meta: FINALIZED_META };
      },
    },
    async get(path, query, options) {
      calls.push('coingecko');
      assert.equal(path, `/onchain/networks/solana/tokens/${MINT}/info`);
      assert.deepEqual(query, {});
      assert.deepEqual(options, { toolId: tool.id });
      if (reportedError) throw reportedError;
      return {
        data: { data: { id: `solana_${MINT}`, attributes: { address: MINT, mint_authority: 'no', freeze_authority: 'no', ...reported } } },
        meta: REPORTED_META,
      };
    },
  };
  return { calls, client };
}

function providerError(code, status = 502, details) {
  return new AppError('Fixture provider error.', { code, status, details });
}

test('authority policies expose exact provider requirements and bounded quote estimates', () => {
  const cases = {
    finalized: { providers: ['solana'], mode: 'all' },
    reported: { providers: ['coingecko'], mode: 'all' },
    fallback: { providers: ['solana', 'coingecko'], mode: 'any' },
    compare: { providers: ['solana', 'coingecko'], mode: 'all' },
  };
  for (const [policy, requirements] of Object.entries(cases)) {
    assert.deepEqual(tool.providerRequirements({ tokenAddress: MINT, policy }), requirements);
    assert.equal(tool.estimateProviderCalls({ tokenAddress: MINT, policy }), requirements.providers.length);
  }
  assert.equal(tool.estimateProviderCalls({ tokenAddress: MINT }), 1);
  assert.throws(() => tool.prepare({ tokenAddress: 'SOL', policy: 'fallback' }), { code: 'INVALID_TOKEN_ADDRESS' });
  assert.throws(() => tool.prepare({ tokenAddress: MINT, policy: 'random' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => tool.prepare({ tokenAddress: MINT, extra: true }), { code: 'INVALID_ARGUMENT' });
});

test('finalized reads only native RPC and exposes the slot and exact authority', async () => {
  const { client, calls } = mockedClient();
  const result = await tool.prepare({ tokenAddress: MINT })(client);
  assert.equal(result.status, 'complete');
  assert.deepEqual(calls, ['solana']);
  assert.equal(result.data.selectedSource, 'solana');
  assert.equal(result.data.sources.solana.slot, 73);
  assert.deepEqual(result.data.mintAuthority, { active: true, address: AUTHORITY });
  assert.deepEqual(result.data.freezeAuthority, { active: false, address: null });
  assert.equal(result.data.coverage[0].requestId, FINALIZED_META.requestId);
});

test('reported reads only CoinGecko and distinguishes unknown flags', async () => {
  const { client, calls } = mockedClient({ reported: { mint_authority: null, freeze_authority: 'yes' } });
  const result = await tool.prepare({ tokenAddress: MINT, policy: 'reported' })(client);
  assert.equal(result.status, 'partial');
  assert.deepEqual(calls, ['coingecko']);
  assert.equal(result.data.selectedSource, 'coingecko');
  assert.equal(result.data.sources.coingecko.basis, 'reported');
  assert.deepEqual(result.data.mintAuthority, { active: null, address: null });
  assert.deepEqual(result.data.freezeAuthority, { active: true, address: null });

  const unknown = mockedClient({ reported: { mint_authority: 'unknown', freeze_authority: undefined } });
  const missing = await tool.prepare({ tokenAddress: MINT, policy: 'reported' })(unknown.client);
  assert.equal(missing.status, 'no_data');
  assert.equal(missing.data.selectedSource, null);
  assert.equal(missing.data.coverage[0].status, 'unavailable');
});

test('fallback only executes its alternate after a supported transient or provisioning failure', async () => {
  const run = tool.prepare({ tokenAddress: MINT, policy: 'fallback' });
  const direct = mockedClient();
  assert.equal((await run(direct.client)).data.fallbackUsed, false);
  assert.deepEqual(direct.calls, ['solana']);

  const eligible = [
    providerError('SOLANA_RPC_TIMEOUT'),
    providerError('MANAGED_PROVIDER_UNAVAILABLE', 503),
    providerError('SOLANA_RPC_REQUEST_FAILED', 502, { upstreamStatus: 503 }),
  ];
  for (const rpcError of eligible) {
    const { client, calls } = mockedClient({ rpcError });
    const result = await run(client);
    assert.deepEqual(calls, ['solana', 'coingecko']);
    assert.equal(result.status, 'complete');
    assert.equal(result.data.fallbackUsed, true);
    assert.equal(result.data.selectedSource, 'coingecko');
    assert.equal(result.data.coverage[0].error, rpcError.code);
    assert.equal(result.data.coverage[1].requestId, REPORTED_META.requestId);
  }
});

test('fallback propagates identity, authorization, quota and terminal RPC errors', async () => {
  const run = tool.prepare({ tokenAddress: MINT, policy: 'fallback' });
  const terminal = [
    providerError('SOLANA_ACCOUNT_NOT_FOUND', 404),
    providerError('SOLANA_ACCOUNT_NOT_MINT', 422),
    providerError('GATEWAY_QUOTA_EXCEEDED', 429),
    providerError('SOLANA_RPC_RATE_LIMITED', 429),
    providerError('SOLANA_RPC_REQUEST_FAILED', 502, { upstreamStatus: 401 }),
    providerError('SOLANA_RPC_REQUEST_FAILED', 502, { upstreamStatus: 200 }),
    providerError('SOLANA_RPC_INVALID_RESPONSE'),
  ];
  for (const rpcError of terminal) {
    const { client, calls } = mockedClient({ rpcError });
    await assert.rejects(run(client), { code: rpcError.code, status: rpcError.status });
    assert.deepEqual(calls, ['solana']);
  }

  const wrongRpc = mockedClient({ rpc: { address: AUTHORITY } });
  await assert.rejects(run(wrongRpc.client), { code: 'SOLANA_RPC_MINT_MISMATCH' });
  assert.deepEqual(wrongRpc.calls, ['solana']);

  const wrongReported = mockedClient({ reported: { address: AUTHORITY } });
  await assert.rejects(tool.prepare({ tokenAddress: MINT, policy: 'reported' })(wrongReported.client), { code: 'COINGECKO_MINT_MISMATCH' });
});

test('compare returns both sources, any explicit discrepancies, and unavailable comparisons', async () => {
  const run = tool.prepare({ tokenAddress: MINT, policy: 'compare' });
  const result = await run(mockedClient().client);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.data.comparisons, [
    { field: 'mintAuthority', finalized: true, reported: false, status: 'disagree' },
    { field: 'freezeAuthority', finalized: false, reported: false, status: 'match' },
  ]);
  assert.equal(result.data.selectedSource, 'solana');

  const partial = await run(mockedClient({ reportedError: providerError('COINGECKO_UPSTREAM_ERROR') }).client);
  assert.equal(partial.status, 'partial');
  assert.ok(partial.data.comparisons.every(({ status }) => status === 'unavailable'));
  assert.equal(partial.data.coverage[1].error, 'COINGECKO_UPSTREAM_ERROR');
});
