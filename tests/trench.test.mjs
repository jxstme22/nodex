import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox } from '../src/sandbox.mjs';
import { AppError } from '../src/errors.mjs';
import { WSOL } from '../src/solana-programs.mjs';
import { TRENCH_EXAMPLES, TRENCH_PLAYBOOKS } from '../src/playbooks/trench.mjs';
import { decodePumpCurve, PUMP, SWAP, pumpCurveAddress, pumpPool, verifyPumpPool } from '../src/playbooks/trench-pump.mjs';
import { decimal } from '../src/playbooks/trench-market.mjs';

const [call, wave, price] = TRENCH_PLAYBOOKS;
const sample = price.examples[0];
const sandbox = () => createSandbox().clientForRun();
const run = async (pb, args, client = sandbox()) => (await pb.prepare(args)(client)).data;
const failed = (code) => async () => { throw new AppError('hidden upstream detail', { code, status: 502 }); };

// Solana mainnet getMultipleAccounts at slot 480494433, first 115 bytes, December 12 2026.
// WINGS migrated in tx 3zg62QjfCJWoXGXbfMGBiswUvMdjehcF59oFdnSfzSzcjcQtsCurkW9ZxhZcNyFtanPuWEzfXuyBoX7h5PfSXCm3.
const WINGS = 'GLuZqa5gCh9GX1hH1qaSj5PRz19Ab1kAVGgJLGtipump';
const curve = {
  address: '6GTGPH5JYRaDiE8hD2fm8bKpnx5KBx4WnQsrZPdLQcfV', owner: PUMP, exists: true, executable: false,
  data: Buffer.from('F7f4N2DYrGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAxqR+jQMAAd/teiszttfbJg8Tr7d3a7kpYD925GyHzZ2FY20j6xN2AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==', 'base64'),
};
const migrated = {
  address: 'J8dZLH9RY8Mo3gUa1dW1fDZS8Qnb6hSMHSfsovuBzioV', owner: SWAP, exists: true, executable: false,
  data: Buffer.from('8ZptBBGxbbz+AAAvd5UXao5zkURakRCUpmHu3OogHsU4+Aibtly7rm9rLuP4xqkNehYW7pPKCEfaV/05+S1gdVI3FgSQFMn05KF/BpuIV/6rgYT7aH9jRhjANdrEOdwa6ztVmKDwAAAAAAGpvgm0s/gdVQ==', 'base64'),
};

test('Pump curve and canonical pool agree with recorded mainnet accounts and reject lookalikes', () => {
  assert.equal(pumpCurveAddress(WINGS), curve.address);
  const parsed = decodePumpCurve(curve, WINGS);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.mayhem, true);
  assert.equal(parsed.quoteMint, WSOL);
  assert.ok(parsed.creator);
  assert.equal(decodePumpCurve(curve, sample.tokenAddress), null);
  assert.equal(decodePumpCurve({ ...curve, owner: SWAP }, WINGS), null);
  assert.equal(decodePumpCurve({ ...curve, data: curve.data.slice(0, 48) }, WINGS), null);
  assert.equal(pumpPool(WINGS).address, migrated.address);
  assert.ok(verifyPumpPool(migrated, WINGS));
  assert.ok(!verifyPumpPool({ ...migrated, executable: true }, WINGS));
  assert.ok(!verifyPumpPool(migrated, sample.tokenAddress));
  for (const index of [0, 8, 9, 12, 45, 76]) {
    const data = Buffer.from(migrated.data);
    data[index] ^= 1;
    assert.equal(verifyPumpPool({ ...migrated, data }, WINGS), false);
  }
});

test('trench sandbox examples return verifiable compact and full results within their budgets', async () => {
  for (const pb of TRENCH_PLAYBOOKS) {
    for (const format of ['compact', 'full']) {
      const result = await run(pb, { ...TRENCH_EXAMPLES[pb.id], format });
      assert.equal(result.status, 'complete', pb.id);
      assert.equal(result.playbook.id, pb.id);
      assert.ok(result.coverage.length <= pb.maxProviderCalls);
      assert.ok(new Set(result.coverage.map((c) => c.provider)).size >= 2);
      assert.ok(result.checks.length && result.checks.every((c) => c.agree));
      assert.ok(result.summary.highlights.length >= 2);
      assert.equal('details' in result, format === 'full');
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    }
  }
});

test('reject malformed tip links, arbitrary social URLs, invalid UTC timestamps and invalid controls', () => {
  for (const query of [null, 'A', 'xx\nyy', 'https://pump.fun@invalid.test/coin/' + WINGS, 'https://example.org', WSOL, '1'.repeat(44)]) {
    assert.throws(() => call.prepare({ query }), { status: 400 });
  }
  for (const seenAt of [null, 1, '2025-02-29T15:30:00Z', '2025-02-08', '2099-02-08T00:00:00Z']) {
    assert.throws(() => call.prepare({ query: WINGS, seenAt }), { status: 400 });
  }
  for (const amountRaw of [null, 1, 0, '0', '1.1', '+1', '-1', '01', '18446744073709551616']) {
    assert.throws(() => price.prepare({ ...sample, amountRaw }), { status: 400 });
    assert.throws(() => wave.prepare({ amountRaw }), { status: 400 });
  }
  for (const opts of [{ venue: 'unknown' }, { windowMinutes: 0 }, { maxAgeMinutes: 3 }, { windowMinutes: 5, maxAgeMinutes: 15 },
    { minTradeUsd: NaN }, { maxAgeMinutes: '10' }, { minTradeUsd: -1 }, { format: 'json' }, { unexpected: 2 }]) {
    assert.throws(() => wave.prepare(opts), { status: 400 });
  }
  for (const opts of [{ slippageBps: 501 }, { slippageBps: 0 }, { tokenAddress: WSOL }]) {
    assert.throws(() => price.prepare({ ...sample, ...opts }), { status: 400 });
  }
});

test('a repeated symbol offers distinct mints without guessing and links never leave TracePier', async () => {
  const c = sandbox();
  const quoteCalls = [];
  const check = await run(call, { query: '$WAVE', amountRaw: '12345' }, { ...c, jupiter: { ...c.jupiter, getQuote: () => quoteCalls.push('quote') } });
  assert.equal(check.summary.resolution, 'unresolved');
  assert.equal(check.status, 'partial');
  assert.equal(check.summary.candidates.length, 2);
  assert.ok(check.summary.candidates.every((x) => x.mintVerified));
  assert.equal(quoteCalls.length, 0);
  const mint = check.summary.candidates[0].mint;
  const seenAt = new Date(Date.now() - 260_000).toISOString();
  const result = await run(call, { query: 'https://pump.fun/coin/' + mint + '?ref=do-not-forward', seenAt, amountRaw: '1000000000' }, c);
  assert.equal(result.summary.launch.status, 'on_curve');
  assert.equal(result.summary.resolution, 'mint_matched');
  assert.equal(result.summary.exit.status, 'quoted');
  assert.ok(result.summary.elapsedSeconds >= 260);
  assert.equal(result.summary.windows[0].buys, 6);
  assert.ok(!JSON.stringify(result).includes('do-not-forward'));
  const spoof = await run(call, { query: 'https://pump.fun/coin/' + sample.tokenAddress, amountRaw: '1000' }, c);
  assert.equal(spoof.summary.resolution, 'unresolved');
  assert.equal(spoof.summary.exit, null);
  const old = await run(call, { query: mint, seenAt: '2022-01-01T00:00:00Z' }, c);
  assert.equal(old.status, 'partial');
  assert.ok(old.summary.windows[0].historyLimited);
});

test('second wave needs more than one new buyer and verifies current associated accounts', async () => {
  const result = await run(wave, { format: 'full' });
  const [yes, no] = result.summary.pools;
  assert.deepEqual(yes.buyCounts, [3, 0, 3]);
  assert.deepEqual(yes.buyCounts, no.buyCounts);
  assert.equal(no.newBuyers, 0);
  assert.equal(no.returningBuyers, 1);
  assert.equal(no.accepted, false);
  assert.deepEqual(result.summary.shortlist, [yes.mint]);
  assert.equal(yes.retainedBuyers, 3);
  assert.equal(yes.exit.amountRaw, '1000000000');
  assert.equal(result.details.accounts[0].sampledBalances.length, 3);
  const tiny = await run(wave, { minTradeUsd: 20 });
  assert.equal(tiny.summary.shortlist.length, 0);
  assert.equal((await run(wave, { venue: 'pumpswap' })).status, 'no_data');
  const c = sandbox();
  const missing = await run(wave, {}, { ...c, solana: { ...c.solana, getAccounts: async (addresses, opts, meta) => {
    const r = await c.solana.getAccounts(addresses, opts, meta);
    if (opts.length === 109) r.data.accounts.forEach((a) => { a.data = new Uint8Array(109); });
    return r;
  } } });
  assert.equal(missing.summary.shortlist.length, 0);
});

test('a truncated page, multi-leg transactions or unavailable finality never imply a rebound', async () => {
  for (const mode of ['cap', 'multi', 'anomaly', 'invalid', 'rpc', 'stale-balance']) {
    const c = sandbox();
    const result = await run(wave, {}, {
      ...c, solana: { ...c.solana, ...(mode === 'rpc' && { getSignatureStatuses: failed('SOLANA_RPC_TIMEOUT') }),
        getAccounts: async (...args) => {
          const result = await c.solana.getAccounts(...args);
          if (mode === 'stale-balance') result.data.slot = 1;
          return result;
        } },
      get: async (...args) => {
        const r = await c.get(...args);
        if (!args[0].endsWith('/trades')) return r;
        const tape = r.data.data;
        if (mode === 'cap') while (tape.length < 300) tape.push(tape[0]);
        if (mode === 'multi') tape.push(tape[0], tape[1], tape[2]);
        if (mode === 'anomaly') tape[3].attributes.is_anomalous = true;
        if (mode === 'invalid') tape[0].attributes.to_token_address = WSOL;
        return r;
      },
    });
    assert.equal(result.status, 'partial', mode);
    assert.deepEqual(result.summary.shortlist, [], mode);
  }
});

test('exit ladder preserves every raw digit, rounds fractions down, and does not quote zero', async () => {
  const c = sandbox();
  const calls = [];
  const client = { ...c, jupiter: { ...c.jupiter, getQuote: async (r) => {
    calls.push(r.amount);
    return { data: { ...r, swapMode: 'ExactIn', inAmount: r.amount, outAmount: '10000000000000000001', otherAmountThreshold: '9999999999999999999',
      priceImpactPct: 0.012, route: [{ label: 'test' }] }, meta: { fetchedAt: new Date().toISOString() } };
  } } };
  const amountRaw = '18446744073709551615';
  const result = await run(price, { ...sample, amountRaw }, client);
  assert.deepEqual(calls.splice(0), ['4611686018427387903', '9223372036854775807', amountRaw]);
  assert.equal(result.summary.quotes[0].solOut, '10000000000.000000001');
  assert.equal(result.summary.quotes[0].minimumSol, '9999999999.999999999');
  assert.equal(result.summary.quotes[0].priceImpactPct, 1.2);
  assert.equal(decimal('0', 9), '0');
  assert.equal(decimal('10000000000', 9), '10');
  assert.equal(decimal('10', 0), '10');
  const dust = await run(price, { ...sample, amountRaw: '1' }, client);
  assert.deepEqual(calls, ['1']);
  assert.deepEqual(dust.summary.quotes.map((x) => x.status), ['too_small', 'too_small', 'quoted']);
});

test('exit distinguishes a route failure, stale output and faults without leaking upstream data', async () => {
  const c = sandbox();
  const q = c.jupiter.getQuote;
  const result = await run(price, sample, { ...c, jupiter: { ...c.jupiter, getQuote: async (args) => {
    if (args.amount === '25000000000') return failed('JUPITER_NO_ROUTE')();
    if (args.amount === '50000000000') return failed('JUPITER_TIMEOUT')();
    const r = await q(args);
    r.meta.fetchedAt = '2024-01-01T00:00:00Z';
    return r;
  } } });
  assert.deepEqual(result.summary.quotes.map((x) => x.status), ['no_route', 'unavailable', 'stale']);
  assert.equal(result.status, 'partial');
  assert.equal(result.riskLevel, 'high');
  assert.ok(!JSON.stringify(result).includes('hidden upstream detail'));
  const missing = await run(price, sample, { ...c, jupiter: undefined, solana: undefined });
  assert.equal(missing.status, 'partial');
  assert.equal(missing.riskLevel, 'unknown');
});

test('a large gap from the pool mark is surfaced even if the router reports zero impact', async () => {
  const c = sandbox();
  const result = await run(price, sample, { ...c, jupiter: { ...c.jupiter, getQuote: async args => {
    const q = await c.jupiter.getQuote(args);
    q.data.priceImpactPct = 0;
    if (args.amount === sample.amountRaw) {
      q.data.outAmount = (BigInt(q.data.outAmount) / 2n).toString();
      q.data.otherAmountThreshold = (BigInt(q.data.otherAmountThreshold) / 2n).toString();
    }
    return q;
  } } });
  assert.deepEqual(result.signals.find(s => s.id === 'exit_pool_gap').value.map(row => row.percent), [100]);
  assert.equal(result.riskLevel, 'elevated');
});

