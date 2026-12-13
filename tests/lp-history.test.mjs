import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSandbox } from '../src/sandbox.mjs';
import { LP_HISTORY_PLAYBOOKS } from '../src/playbooks/lp-history.mjs';
import { historyTransaction } from '../src/playbooks/lp-history-events.mjs';
import { findResets } from '../src/playbooks/lp-history-accounting.mjs';
import { DLMM_PROGRAM } from '../src/playbooks/dlmm-state.mjs';
import { AppError } from '../src/errors.mjs';
import { WSOL } from '../src/solana-programs.mjs';

const [replay, fees] = LP_HISTORY_PLAYBOOKS;
const { wallet } = replay.examples[0];
const fixture = JSON.parse(readFileSync(new URL('./fixtures/lp-history-chain.json', import.meta.url), 'utf8'));
const [close, open, deposit] = fixture.transactions;
const [owner, , position] = close.transaction.message.accountKeys;
const ref = t => ({ slot: t.slot, signature: t.transaction.signatures[0], blockTime: t.blockTime, err: null });
const getClient = () => createSandbox().clientForRun();
const run = async (tool, args = { wallet }, client = getClient()) => (await tool.prepare(args)(client)).data;

test('DLMM owner and query validation happen before provider access', () => {
  for (const tool of [replay, fees]) {
    for (const args of [{}, { wallet: '1'.repeat(33) }, { wallet, position: '' }, { wallet, pool: null },
      { wallet, limit: 0 }, { wallet, limit: 13 }, { wallet, limit: 2.5 }, { wallet, token: 'x' }, { wallet, format: 'invalid' }]) {
      assert.throws(() => tool.prepare(args), e => e.code === 'INVALID_ARGUMENT');
    }
    assert.equal(tool.maxProviderCalls, 21);
  }
});

test('two same-pool positions have one verified quick reset and one set of claimed fees', async () => {
  const result = await run(replay, { wallet, format: 'full' });
  assert.equal(result.status, 'complete');
  assert.equal(result.coverage.length, 11);
  assert.equal(result.details.inspectedTransactions.length, 4);
  assert.ok(result.checks.length >= 2 && result.checks.every(c => c.agree));
  const { positions, resets, events } = result.summary;
  assert.equal(positions.length, 2);
  assert.ok(positions.every(p => p.completeHistory && p.vaultsReconciled));
  assert.equal(resets.length, 1);
  assert.equal(resets[0].previousWithdrawal, 'Y');
  assert.equal(resets[0].nextDeposit, 'Y');
  assert.equal(resets[0].change, 'shifted');
  assert.equal(resets[0].seconds, 15);
  assert.equal(events.filter(e => e.kind === 'claim').length, 2);
  assert.deepEqual(positions.map(p => p.claimedRaw), [['0', '100000'], ['0', '120000']]);
  assert.ok(events.every(e => e.pool && e.position && Number.isFinite(Date.parse(e.at))));
});

test('holding comparison does not double count reinvested claims or recycled principal', async () => {
  const { summary, signals } = await run(fees);
  const c = summary.comparison;
  assert.equal(c.comparable, true);
  assert.equal(c.networkFeeLamports, '20000');
  assert.equal(c.inventory[0].contributionRaw, '1000000000');
  assert.equal(c.inventory[1].contributionRaw, '0');
  assert.equal(c.claimedFeesUsd, 0.2199494);
  assert.equal(c.vsHoldUsd, -0.00653212);
  assert.equal(c.vsSolUsd, c.vsHoldUsd);
  assert.ok(Math.abs(c.claimedFeesUsd + c.inventoryDriftUsd - c.networkFeesUsd - c.vsHoldUsd) < 1e-8);
  assert.ok(signals.some(s => s.id === 'lp_vs_holding' && s.severity === 'warning'));
  const second = await run(fees, { wallet, position: summary.positions[1].position });
  assert.equal(second.summary.positions.length, 1);
  assert.equal(second.summary.comparison.vsSolUsd, null);
  assert.equal(second.summary.comparison.networkFeeLamports, '10000');
});

test('truncation, mismatched owner and missing data withhold financial verdicts', async () => {
  const { summary, status } = await run(fees, { wallet, limit: 2 });
  assert.equal(status, 'partial');
  assert.equal(summary.truncated, true);
  assert.equal(summary.comparison.vsHoldUsd, null);
  assert.equal(summary.positionComparisons.length, 1);
  const isolated = await run(fees, { wallet, position: summary.positions[0].position });
  assert.deepEqual(summary.positionComparisons[0].comparison, isolated.summary.comparison);
  const unknown = await run(fees, { wallet: WSOL, position: summary.positions[0].position });
  assert.equal(unknown.status, 'no_data');
  assert.deepEqual(unknown.summary.positions, []);
  assert.equal(unknown.summary.comparison.vsHoldUsd, null);
  const client = getClient();
  client.solana.getSignaturesForAddress = async () => { throw new AppError('Private provider error', { code: 'SOLANA_RPC_ERROR' }); };
  const failed = await run(fees, { wallet }, client);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.riskLevel, 'unknown');
  assert.doesNotMatch(JSON.stringify(failed), /Private provider error/);
});

test('an empty or unavailable LP history skips unnecessary mint RPC reads', async () => {
  for (const expected of ['no_data','failed']) {
    const client = getClient();
    client.solana.getSignaturesForAddress = async () => {
      if (expected === 'failed') throw new AppError('Unavailable', { code:'SOLANA_RPC_RATE_LIMITED', status:429 });
      return {data:[]};
    };
    client.solana.getAccounts = async () => assert.fail('No pool or inventory can be valued');
    client.solana.getTransaction = async () => assert.fail('No transaction to fetch');
    const result = await run(fees, {wallet}, client);
    assert.equal(result.status,expected);
    assert.deepEqual(result.coverage.filter(c=>c.provider==='solana').map(c=>c.id),['history']);
    assert.ok(result.checks.some(c=>c.subject===WSOL && c.agree===true));
    assert.equal(result.summary.comparison.comparable,false);
  }
});

test('malformed reference pages are unavailable and never treated as empty or complete', async () => {
  const fixtureClient = getClient();
  const { data: rows } = await fixtureClient.solana.getSignaturesForAddress(wallet, { limit: 9 });
  for (const data of [{}, null, [null], [{}], [rows[0], rows[0]], [...rows].reverse(),
    [{ ...rows[0], signature: 'bad' }], [{ ...rows[0], confirmationStatus: 'confirmed' }], Array(10).fill(rows[0])]) {
    const client = getClient();
    client.solana.getSignaturesForAddress = async () => ({ data });
    client.solana.getTransaction = async () => assert.fail('An invalid index cannot select transactions');
    const result = await run(replay, { wallet }, client);
    assert.equal(result.status, 'failed');
    assert.equal(result.coverage[0].status, 'unavailable');
    assert.equal(result.summary.comparison.comparable, false);
  }
  const client = getClient();
  const { getSignaturesForAddress } = client.solana;
  client.solana.getSignaturesForAddress = async (address, options) =>
    address === wallet ? getSignaturesForAddress(address, options) : { data: [null] };
  const partial = await run(fees, { wallet }, client);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.summary.positions.length, 2);
  assert.ok(partial.summary.positions.every(p => !p.completeHistory));
  assert.equal(partial.summary.comparison.comparable, false);
  assert.deepEqual(partial.summary.positionComparisons, []);
});

test('malformed pair or mint account pages preserve history and withhold valuations', async () => {
  for (const id of ['pairs', 'mint-accounts']) {
    for (const bad of [null, {}, { data: { accounts: {} } }, { data: { accounts: [null] } },
      { data: { accounts: [{ address: WSOL, exists: false }, { address: WSOL, exists: false }] } }]) {
      const client = getClient();
      const { getAccounts } = client.solana;
      client.solana.getAccounts = async (addresses, options) =>
        (options.length === 152) === (id === 'pairs') ? bad : getAccounts(addresses, options);
      const result = await run(fees, { wallet }, client);
      assert.equal(result.status, 'partial');
      assert.equal(result.coverage.find(c => c.id === id).status, 'unavailable');
      assert.equal(result.summary.positions.length, 2);
      assert.equal(result.summary.comparison.vsHoldUsd, null);
      assert.deepEqual(result.summary.positionComparisons, []);
    }
  }
});

test('two near-consensus prices can reverse a close call and must withhold it', async () => {
  const client = getClient();
  const { getPrices } = client.jupiter;
  client.jupiter.getPrices = async (...args) => {
    const response = structuredClone(await getPrices(...args));
    for (const p of response.data.prices) p.usdPrice *= p.mint === WSOL ? 0.96 : 1.04;
    return response;
  };
  const result = await run(fees, { wallet }, client);
  assert.ok(result.checks.every(c => c.agree));
  assert.equal(result.status, 'partial');
  const { comparison } = result.summary;
  assert.equal(comparison.vsHoldUsd, null);
  assert.equal(comparison.comparable, false);
  assert.match(comparison.reasons[0], /reverse the outcome/);
  assert.ok(comparison.sensitivityUsd[0] < 0 && comparison.sensitivityUsd[1] > 0);
});

test('same-second reopenings are ambiguous and absent price providers preserve the timeline', async () => {
  const { solana } = getClient();
  const result = await run(replay, { wallet }, { solana });
  assert.equal(result.status, 'partial');
  assert.equal(result.summary.comparison.comparable, false);
  const [first, second] = result.summary.positions;
  assert.equal(findResets([first, { ...second, openedAt: first.closedAt }]).length, 0);
});

test('missing transaction, vault mismatch or independent price disagreement prevent a comparison', async () => {
  for (const problem of ['archive', 'vault', 'prices', 'position', 'slot']) {
    const client = getClient();
    const { getTransaction, getSignaturesForAddress } = client.solana;
    if (problem === 'prices') client.get = async () => ({ data: { data: { attributes: { token_prices: { [WSOL]: '0.01' } } } } });
    if (problem === 'position' || problem === 'slot') client.solana.getSignaturesForAddress = async (k, opts) => {
      const res = await getSignaturesForAddress(k, opts);
      if (k !== wallet && problem === 'position') res.data.pop();
      if (k !== wallet && problem === 'slot') res.data[0].slot++;
      return res;
    };
    if (problem === 'archive' || problem === 'vault') client.solana.getTransaction = async (...args) => {
      if (problem === 'archive') throw new AppError('Missing', { code: 'MISSING_TRANSACTION' });
      const res = await getTransaction(...args);
      res.data.meta.postTokenBalances[0].uiTokenAmount.amount = '1000';
      return res;
    };
    const d = await run(fees, { wallet }, client);
    assert.equal(d.status, 'partial', problem);
    assert.equal(d.summary.comparison.comparable, false, problem);
    assert.equal(d.summary.comparison.vsHoldUsd, null);
  }
});

test('public DLMM inner events decode original shape, first funding via rebalance, and dual ClaimFee versions', () => {
  const first = historyTransaction(deposit, ref(deposit));
  assert.equal(first.events[0].lowerBin, -275);
  assert.equal(first.events[0].upperBin, -217);
  assert.equal(first.events[1].shape, 'spot');
  assert.equal(first.events[1].y, '6999999953');
  const created = historyTransaction(open, ref(open));
  assert.equal(created.events[1].kind, 'rebalance');
  assert.equal(created.events[1].addedX, '1704389062');
  assert.equal(created.events[1].addedY, '56860335');
  const closed = historyTransaction(close, ref(close));
  assert.deepEqual(closed.events.map(e => e.kind), ['remove', 'claim', 'close']);
  assert.equal(closed.events[0].x, '1767882489');
  assert.equal(closed.events[0].y, '55236121');
  assert.equal(closed.events.at(-1).owner, owner);
  assert.equal(historyTransaction({ ...close, slot: 0 }, ref(close)), null);
  assert.equal(historyTransaction({ ...close, blockTime: 1 }, ref(close)), null);
  const absent = structuredClone(close);
  absent.meta.preTokenBalances.length = 0;
  assert.equal(historyTransaction(absent, ref(close)).deltas.size, 0);
  const forged = structuredClone(close);
  forged.transaction.message.accountKeys[forged.transaction.message.accountKeys.indexOf(DLMM_PROGRAM)] = WSOL;
  assert.deepEqual(historyTransaction(forged, ref(close)).events, []);
});

function captured(unsupported) {
  const transactions = [close, open];
  const { pair, mints } = fixture;
  const indexed = new Map(transactions.map(t => [ref(t).signature, t]));
  const prices = { [WSOL]: 60, [mints[0].mint]: 0.001 };
  return {
    async get() { return { data: { data: { attributes: { token_prices: prices } } } }; },
    jupiter: { async getPrices() { return { data: { prices: Object.entries(prices).map(([mint, usdPrice]) => ({ mint, usdPrice, priced: true })) } }; } },
    solana: {
      async getTransaction(k) { return { data: indexed.get(k) }; },
      async getSignaturesForAddress() { return { data: transactions.map(ref) }; },
      async getAccounts(keys) {
        return { data: { accounts: keys.map(address => {
          const mint = mints.find(m => m.mint === address);
          const data = Buffer.from(mint?.data ?? pair, 'base64');
          if (unsupported && mint === mints[0]) data.writeUInt16LE(1, 166);
          return { address, owner: mint?.owner ?? DLMM_PROGRAM, data, exists: true, executable: false };
        }) } };
      },
    },
  };
}

test('closed mainnet position reconciles both vaults at synthetic prices, unsupported Token-2022 mints are excluded', async () => {
  const result = await run(fees, { wallet: owner, position }, captured(false));
  assert.equal(result.status, 'complete');
  const { positions, comparison } = result.summary;
  assert.equal(positions[0].fundingSide, 'both');
  assert.equal(positions[0].rebalanceCount, 1);
  assert.equal(positions[0].vaultsReconciled, true);
  assert.equal(comparison.networkFeeLamports, '15000');
  assert.equal(comparison.claimedFeesUsd, 0);
  assert.equal(comparison.comparable, true);
  const withheld = await run(fees, { wallet: owner, position }, captured(true));
  assert.equal(withheld.status, 'partial');
  assert.equal(withheld.summary.comparison.vsHoldUsd, null);
});

