import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { prepareTool } from '../src/registry.mjs';

const tokenAddress = 'So11111111111111111111111111111111111111112';
const toolId = 'cn.solana.supply_distribution';

function fixture({ accountSlot = 100, accountsUnavailable = false } = {}) {
  const calls = [];
  const client = { solana: {
    async getMint(address, { toolId }) {
      calls.push(toolId);
      return { data: { address, supplyRaw: '18446744073709551600', decimals: 9, slot: 100 }, meta: { provider: 'solana' } };
    },
    async getLargestAccounts(address, { toolId }) {
      calls.push(toolId);
      if (accountsUnavailable) throw new AppError('rate limited', { code: 'SOLANA_RPC_RATE_LIMITED', status: 429 });
      const accounts = [
        { address: '11111111111111111111111111111111', amountRaw: '4611686018427387900', decimals: 9 },
        { address: '22222222222222222222222222222222', amountRaw: '4611686018427387900', decimals: 9 },
      ];
      return { data: { address, slot: accountSlot, accounts }, meta: { provider: 'solana' } };
    },
  } };
  return { client, calls };
}

test('native supply distribution meters two RPC methods and computes exact slot-aligned concentration', async () => {
  const { client, calls } = fixture();
  const tool = prepareTool(toolId, { tokenAddress });
  assert.equal(tool.maxProviderCalls, 2);
  const result = await tool.run(client);
  assert.equal(result.status, 'complete');
  assert.equal(result.data.sampledAmountRaw, '9223372036854775800');
  assert.equal(result.data.shareBps, 5000);
  assert.deepEqual(calls, ['solana.rpc.mint', 'solana.rpc.largest_token_accounts']);
});

test('native supply distribution withholds shares for different slots and preserves partial RPC results', async () => {
  const { run } = prepareTool(toolId, { tokenAddress });
  const differentSlots = await run(fixture({ accountSlot: 101 }).client);
  assert.equal(differentSlots.data.shareBps, null);
  const rateLimited = await run(fixture({ accountsUnavailable: true }).client);
  assert.equal(rateLimited.status, 'partial');
  assert.equal(rateLimited.data.largestTokenAccounts, null);
  assert.equal(rateLimited.data.coverage[1].error, 'SOLANA_RPC_RATE_LIMITED');
});
