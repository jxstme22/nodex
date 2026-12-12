import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool } from '../src/registry.mjs';
import { AppError } from '../src/errors.mjs';

const tokenAddress = 'So11111111111111111111111111111111111111112';

test('registry maps token info to the fixed CoinGecko endpoint', async () => {
  let call;
  const client = { async get(path, query) { call = { path, query }; return { data: { data: {} }, meta: { provider: 'coingecko', requestId: 'x', fetchedAt: 'now', sourceUrl: 'https://example.test/path', latencyMs: 1, upstreamStatus: 200 } }; } };
  const result = await executeTool('cg.onchain.token_info', { network: 'solana', tokenAddress }, client);
  assert.equal(call.path, `/onchain/networks/solana/tokens/${tokenAddress}/info`);
  assert.equal(result.toolId, 'cg.onchain.token_info');
});

test('registry rejects arbitrary tool IDs and unsupported networks', async () => {
  const client = { async get() { throw new Error('should not be called'); } };
  await assert.rejects(() => executeTool('https://attacker.test', {}, client), (error) => error instanceof AppError && error.code === 'UNKNOWN_TOOL');
  await assert.rejects(() => executeTool('cg.onchain.token_info', { network: 'unknown', tokenAddress }, client), (error) => error instanceof AppError && error.code === 'INVALID_NETWORK');
});
