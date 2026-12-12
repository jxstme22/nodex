import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { SWAP_QUOTE_TOOLS } from '../src/tools/swap-quote.mjs';

const [tool] = SWAP_QUOTE_TOOLS;
const INPUT = 'So11111111111111111111111111111111111111112';
const OUTPUT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FEE = '11111111111111111111111111111111';

function quote(overrides = {}) {
  const currentSecond = Math.floor(Date.now() / 1_000);
  return {
    inputMint: INPUT, outputMint: OUTPUT, inAmount: '1234', outAmount: '30000000',
    quotedAt: new Date((currentSecond - 10) * 1_000).toISOString(), ...overrides,
  };
}

function fixture({ prices, timestamps, mints, priceError, beforeMint } = {}) {
  const second = Math.floor(Date.now() / 1_000);
  const calls = [];
  return {
    calls,
    client: {
      async get(path, query, options) {
        calls.push('prices');
        assert.equal(path, `/onchain/simple/networks/solana/token_price/${INPUT},${OUTPUT}`);
        assert.deepEqual(query, { include_inactive_source: true });
        assert.deepEqual(options, { toolId: tool.id });
        if (priceError) throw priceError;
        return {
          data: { data: { attributes: {
            token_prices: prices ?? { [INPUT]: '2.50', [OUTPUT]: '1' },
            last_trade_timestamp: timestamps ?? { [INPUT]: second - 1, [OUTPUT]: String(second - 1) },
          } } },
          meta: { requestId: 'prices-fixture' },
        };
      },
      solana: {
        async getMint(address, options) {
          calls.push(address);
          assert.deepEqual(options, { toolId: tool.id });
          await beforeMint?.(address);
          return {
            data: { address, decimals: address === INPUT ? 2 : 6, slot: 56, ...mints?.[address] },
            meta: { requestId: `mint-${address}` },
          };
        },
      },
    },
  };
}

test('values both exact mint amounts and bounds the quote to one price batch and two mint calls', async () => {
  const { client, calls } = fixture();
  const args = quote({ feeMint: FEE, feeAmount: '1500', slippageBps: 35, priceImpactBps: -16.25 });
  const result = await tool.prepare(args)(client);

  assert.equal(tool.maxProviderCalls, 3);
  assert.deepEqual(calls, ['prices', INPUT, OUTPUT]);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.data.comparison, {
    status: 'available', basis: 'gross_reference_usd', inputValueUsd: '30.85', outputValueUsd: '30', gapBps: '-275.53',
  });
  assert.deepEqual(result.data.quote.fee, { mint: FEE, amountRaw: '1500' });
  assert.equal(result.data.quote.source, 'caller');
  assert.equal(result.data.quote.slippageBps, 35);
  assert.equal(result.data.quote.priceImpactBps, -16.25);
  assert.equal(result.data.references.input.finalizedMintSlot, 56);
  assert.ok(result.data.references.input.lastTradeOffsetSeconds > 0);
  assert.equal(result.data.references.output.amountTokens, '30');
  assert.deepEqual(result.data.references.input.evidenceIds, ['prices', 'input-mint']);
  assert.deepEqual(result.data.coverage.map(({ id, requestId }) => ({ id, requestId })), [
    { id: 'prices', requestId: 'prices-fixture' }, { id: 'input-mint', requestId: `mint-${INPUT}` },
    { id: 'output-mint', requestId: `mint-${OUTPUT}` },
  ]);
});

test('preserves uint64 amounts and decimal strings beyond floating point precision', async () => {
  const { client } = fixture({ prices: { [INPUT]: '1e-18', [OUTPUT]: '1e-18' }, mints: { [INPUT]: { decimals: 0 }, [OUTPUT]: { decimals: 0 } } });
  const args = quote({ inAmount: '18446744073709551614', outAmount: '18446744073709551615' });
  const { data } = await tool.prepare(args)(client);

  assert.equal(data.comparison.inputValueUsd, '18.446744073709551614');
  assert.equal(data.comparison.outputValueUsd, '18.446744073709551615');
  assert.equal(data.comparison.gapBps, '0');
});

test('classifies stale references, mismatched mint identities, and missing timestamps explicitly', async () => {
  const second = Math.floor(Date.now() / 1_000);
  const stale = fixture({ timestamps: { [INPUT]: second - 300, [OUTPUT]: second - 5 } });
  const staleResult = await tool.prepare(quote())(stale.client);
  assert.equal(staleResult.status, 'partial');
  assert.equal(staleResult.data.comparison.gapBps, null);
  assert.deepEqual(staleResult.data.references.input.issues, ['reference_stale']);
  assert.equal(staleResult.data.references.output.referenceValueUsd, '30');

  const mismatch = fixture({ mints: { [OUTPUT]: { address: FEE } } });
  const mismatchResult = await tool.prepare(quote())(mismatch.client);
  assert.equal(mismatchResult.status, 'partial');
  assert.equal(mismatchResult.data.references.output.decimals, null);
  assert.deepEqual(mismatchResult.data.references.output.issues, ['SOLANA_RPC_MINT_MISMATCH']);

  const missing = fixture({ timestamps: {} });
  const missingResult = await tool.prepare(quote())(missing.client);
  assert.equal(missingResult.status, 'no_data');
  assert.deepEqual(missingResult.data.references.input.issues, ['last_trade_timestamp_unknown']);
});

test('skips expired quotes and rejects malformed quote input before calling any providers', async () => {
  const { client, calls } = fixture();
  const expired = await tool.prepare(quote({ quotedAt: new Date(Date.now() - 200_000).toISOString() }))(client);
  assert.equal(expired.status, 'no_data');
  assert.equal(expired.data.reason, 'quote_expired');
  assert.ok(expired.data.coverage.every(({ status }) => status === 'skipped'));
  assert.deepEqual(calls, []);

  for (const issues of [
    { inAmount: 1234 }, { outAmount: '0' }, { outAmount: '18446744073709551616' }, { inputMint: OUTPUT },
    { feeAmount: '1' }, { feeMint: INPUT }, { slippageBps: 10_001 }, { priceImpactBps: null }, { maxAgeSeconds: '120' },
    { quotedAt: '2026-01-01T12:00:00' }, { quotedAt: '2024-02-30T12:00:00Z' }, { quotedAt: '9999-01-01T00:00:00Z' },
  ]) assert.throws(() => tool.prepare(quote(issues)), { code: 'INVALID_ARGUMENT' });
});

test('returns failed when CoinGecko is down and preserves gateway failures after all attempts settle', async () => {
  const offline = fixture({ priceError: new AppError('Timeout.', { code: 'COINGECKO_TIMEOUT', status: 502 }) });
  const failed = await tool.prepare(quote())(offline.client);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.data.coverage[0].error, 'COINGECKO_TIMEOUT');
  assert.equal(failed.data.comparison.gapBps, null);

  let settled = false;
  const limited = fixture({
    beforeMint: async (address) => {
      if (address === INPUT) throw new AppError('Limit reached.', { code: 'GATEWAY_QUOTA_EXCEEDED', status: 429 });
      await new Promise((resolve) => setImmediate(resolve));
      settled = true;
    },
  });
  await assert.rejects(tool.prepare(quote())(limited.client), { code: 'GATEWAY_QUOTA_EXCEEDED' });
  assert.equal(settled, true);
});
