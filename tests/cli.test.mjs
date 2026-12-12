import './helpers/skills-catalog.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { AppError } from '../src/errors.mjs';

const mint = 'So11111111111111111111111111111111111111112';
const tokenInfoId = 'cg.onchain.token_info';

async function invoke(args, createClient = () => assert.fail('This command should work offline.')) {
  let output = '';
  let error = '';
  const exitCode = await runCli(args, {
    stdout: { write(chunk) { output += chunk; } },
    stderr: { write(chunk) { error += chunk; } },
    createClient,
    getPlatform: () => null,
  });
  return { exitCode, output, error };
}

test('CLI lists, discovers, and inspects registered tools offline', async () => {
  const list = await invoke(['list']);
  const inspect = await invoke(['inspect', tokenInfoId]);
  const discover = await invoke(['discover', 'token', 'holders', '--network', ' solana ']);

  for (const result of [list, inspect, discover]) {
    assert.equal(result.exitCode, 0);
    assert.equal(result.error, '');
  }
  const definition = JSON.parse(inspect.output).tool;
  assert.equal(definition.id, tokenInfoId);
  assert.deepEqual(JSON.parse(list.output).tools.find((tool) => tool.id === tokenInfoId), definition);
  // Local runs with your own keys can still inspect raw source tools; discovery suggests skills only.
  assert.equal(JSON.parse(discover.output).results.find((tool) => tool.toolId === 'cn.solana.holder_snapshot').network, 'solana');
  assert.ok(!JSON.parse(discover.output).results.some((tool) => tool.toolId === tokenInfoId));
});

test('CLI rejects non-object tool arguments before creating a provider client', async () => {
  const result = await invoke(['run', tokenInfoId, '[]']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output, '');
  assert.equal(JSON.parse(result.error).error.code, 'INVALID_ARGUMENT');
});

test('CLI executes a registered tool and redacts the provider key from errors', async () => {
  const apiKey = 'test-only-provider-secret';
  const args = ['run', tokenInfoId, JSON.stringify({ tokenAddress: mint })];
  const success = await invoke(args, () => ({
    apiKey,
    async get(path) {
      assert.equal(path, `/onchain/networks/solana/tokens/${mint}/info`);
      return { data: { data: { attributes: { name: 'Wrapped SOL' } } }, meta: {} };
    },
  }));
  assert.equal(success.exitCode, 0);
  assert.equal(JSON.parse(success.output).data.data.attributes.name, 'Wrapped SOL');

  const failure = await invoke(args, () => ({
    apiKey,
    async get() {
      throw new AppError('CoinGecko returned an authentication error.', {
        code: 'COINGECKO_AUTH_ERROR',
        details: { upstreamMessage: `Invalid key: ${apiKey}` },
      });
    },
  }));
  assert.equal(failure.exitCode, 1);
  assert.equal(failure.output, '');
  assert.equal(JSON.parse(failure.error).error.details.upstreamMessage, 'Invalid key: [redacted]');
  assert.ok(!failure.error.includes(apiKey));
});

test('CLI returns failed research reports as JSON with a nonzero exit code', async () => {
  const result = await invoke(['research', 'review this token', '--token', mint, '--network', 'solana'], () => ({
    async get() {
      throw new AppError('CoinGecko is unavailable.', { code: 'COINGECKO_NETWORK_ERROR' });
    },
  }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.error, '');
  const report = JSON.parse(result.output);
  assert.equal(report.status, 'failed');
  assert.equal(report.results.review.token.address, mint);
});
