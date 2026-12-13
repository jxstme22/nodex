import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { createSandbox } from '../src/sandbox.mjs';
import { encodeBase58 } from '../src/solana-client.mjs';
import { pubkeyBytes, WSOL } from '../src/solana-programs.mjs';
import { DLMM_PLAYBOOKS } from '../src/playbooks/dlmm.mjs';
import { LP_HISTORY_PLAYBOOKS } from '../src/playbooks/lp-history.mjs';
import { decodeDlmmPair, binArrayAddress } from '../src/playbooks/dlmm-state.mjs';
import { SANDBOX_DLMM_PAIR } from '../src/playbooks/dlmm-sandbox.mjs';
import { AppError } from '../src/errors.mjs';

const [discover, compare] = DLMM_PLAYBOOKS;
const rateCard = parseRateCard(readFileSync(new URL('../config/rate-card-v1.json', import.meta.url), 'utf8'));

// Use the real live-mode quote, reservation and meter, with exclusively local
// provider doubles. The gateway strips tool metadata before external calls.
function meter(t, client, jupiter = true) {
  const store = new GatewayStore(':memory:');
  t.after(() => store.close());
  const access = Object.fromEntries(['solana', 'coingecko', 'jupiter', 'raydium'].map(name =>
    [name, { name, enabled: true, configured: name !== 'jupiter' || jupiter }]));
  const gateway = createGateway({ store, client, access });
  const billing = createPayPerUse({ store, gateway, rateCard });
  const { session } = store.createRegisteredAccount({ name: 'Meter', email: 'meter@example.test', passwordHash: 'test', monthlyLimit: 200 });
  const key = store.createIntegrationKey(session.id, { label: 'local-only', mode: 'live' });
  return async (tool, args = tool.examples[0]) => {
    const { run } = await billing.runPlaybook('Bearer ' + key.token, 'test-' + tool.id, {
      toolId: tool.id, arguments: args, maxCostMicros: 0,
    });
    assert.equal(run.billing.chargedMicros, 0);
    assert.equal(run.usage.maxProviderCalls, tool.maxProviderCalls);
    assert.ok(run.usage.attemptedProviderCalls <= run.usage.maxProviderCalls);
    assert.ok(run.usage.attempts.every(a => a.operation === tool.id && a.status !== 'pending'));
    return run;
  };
}

function providers(tool) {
  const client = createSandbox().clientForRun();
  const meta = { toolId: tool.id };
  return {
    ...client,
    get: (path, query) => client.get(path, query, meta),
    solana: { ...client.solana, getAccounts: (keys, opts) => client.solana.getAccounts(keys, opts, meta) },
    jupiter: { ...client.jupiter, getQuote: opts => client.jupiter.getQuote(opts, meta) },
  };
}

test('Live-mode meter skips an unconfigured Jupiter and preserves independent evidence on all six LP Playbooks', async t => {
  for (const tool of [...DLMM_PLAYBOOKS, ...LP_HISTORY_PLAYBOOKS]) {
    const provider = providers(tool);
    provider.jupiter.getQuote = provider.jupiter.getPrices = async () => { throw new Error('Unexpected Jupiter request'); };
    const run = await meter(t, provider, false)(tool);
    const history = LP_HISTORY_PLAYBOOKS.includes(tool);
    assert.deepEqual(run.plan.requirements.providers, history ? ['solana'] : ['coingecko', 'solana']);
    assert.equal(run.result.data.status, 'partial', tool.id);
    assert.ok(!run.usage.attempts.some(a => a.provider === 'jupiter'));
    assert.ok(run.result.data.coverage.some(c => c.provider === 'jupiter' && c.status === 'skipped'));
    if (history) {
      assert.equal(run.result.data.summary.positions.length, 2);
      assert.equal(run.result.data.summary.comparison.comparable, false);
    } else {
      assert.equal(run.usage.attemptedProviderCalls, 4);
      assert.equal(run.result.data.summary.pools[0].exit.status, 'unavailable');
    }
  }
});

test('A Jupiter outage uses one metered attempt and leaves all six LP answers partial', async t => {
  for (const tool of [...DLMM_PLAYBOOKS, ...LP_HISTORY_PLAYBOOKS]) {
    const provider = providers(tool);
    provider.jupiter.getQuote = provider.jupiter.getPrices = async () => {
      throw new AppError('Private upstream diagnostic', { code: 'JUPITER_RATE_LIMITED', status: 429 });
    };
    const run = await meter(t, provider)(tool);
    assert.equal(run.result.data.status, 'partial', tool.id);
    assert.equal(run.usage.attempts.filter(a => a.provider === 'jupiter' && a.status === 'failed').length, 1);
    assert.equal(run.result.data.coverage.find(c => c.provider === 'jupiter').error, 'JUPITER_RATE_LIMITED');
    assert.doesNotMatch(JSON.stringify(run), /Private upstream diagnostic/);
  }
});

test('Discovery stops at five pools, two account batches and thirteen metered attempts', async t => {
  const base = providers(discover);
  const source = decodeDlmmPair(SANDBOX_DLMM_PAIR);
  const bin = index => binArrayAddress(index, Math.floor(source.activeId / 70));
  const original = await base.solana.getAccounts([source.poolAddress, bin(source.poolAddress), source.mintX, WSOL], { length: 10136 });
  const [pair, array, ...mints] = original.data.accounts;
  const accounts = new Map(mints.map(a => [a.address, a]));
  const rows = [];
  const template = (await base.get('/onchain/networks/solana/dexes/meteora/pools', {})).data.data[0];
  for (let i = 1; i <= 8; i++) {
    const address = encodeBase58(Buffer.alloc(32, i));
    const key = bin(address);
    const data = Buffer.from(array.data);
    data.set(pubkeyBytes(address), 24);
    accounts.set(address, { ...pair, address });
    accounts.set(key, { ...array, address: key, data });
    rows.push({ ...template, id: 'solana_' + address, attributes: { ...template.attributes, address } });
  }
  const client = {
    ...base,
    get: async path => path.endsWith('/trades') ? base.get('/onchain/networks/solana/pools/' + source.poolAddress + '/trades', {}) :
      { data: { data: rows } },
    solana: { getAccounts: async (keys, { length }) => ({ data: { slot: original.data.slot,
      accounts: keys.map(k => ({ ...accounts.get(k), data: accounts.get(k).data.subarray(0, length) })) } }) },
  };
  const run = await meter(t, client)(discover, { limit: 5 });
  assert.equal(run.result.data.status, 'complete');
  assert.equal(run.result.data.summary.pools.length, 5);
  assert.equal(run.usage.attemptedProviderCalls, 13);
  for (const [name, count] of [['coingecko', 6], ['jupiter', 5], ['solana', 2]]) {
    assert.equal(run.usage.attempts.filter(a => a.provider === name).length, count);
  }
});

test('Malformed account responses, market data and failed quote adapters cannot create a usable quote or complete verdict', async () => {
  const base = createSandbox().clientForRun();
  const run = async patch => (await compare.prepare(compare.examples[0])({ ...base, ...patch })).data;
  for (const response of [undefined, null, {}, { data: { slot: 42, accounts: {} } }, { data: { slot: 42, accounts: [null] } }]) {
    const report = await run({ solana: { getAccounts: async () => response } });
    assert.equal(report.status, 'failed');
    assert.equal(report.summary.ranges, undefined);
    assert.equal(report.coverage[1].error, 'SOLANA_RPC_INVALID_RESPONSE');
  }
  for (const get of [undefined, async () => ({}), async () => { throw new Error('Private diagnostic'); }]) {
    const report = await run({ get });
    assert.equal(report.status, 'failed');
    assert.doesNotMatch(JSON.stringify(report), /Private diagnostic/);
  }
  for (const corrupt of [
    data => { data.slot -= 1; },
    data => { data.accounts.reverse(); },
    data => { data.accounts[0].data = new Uint8Array(10240); },
  ]) {
    const report = await run({ solana: { async getAccounts(addresses, opts, meta) {
      const response = await base.solana.getAccounts(addresses, opts, meta);
      if (addresses.length > 1) corrupt(response.data);
      return response;
    } } });
    assert.equal(report.status, 'failed');
    assert.equal(report.coverage[2].error, 'SOLANA_RPC_INVALID_RESPONSE');
  }
  for (const jupiter of [{}, { getQuote: async () => undefined }, { getQuote: async () => { throw new Error('Private diagnostic'); } },
    { getQuote: async req => ({ data: { ...req, outAmount: '2.3', otherAmountThreshold: '1' } }) },
    { getQuote: async req => ({ data: { ...req, amount: '1', outAmount: '5', otherAmountThreshold: '4' } }) }]) {
    const report = await run({ jupiter });
    assert.equal(report.status, 'partial');
    assert.equal(report.summary.pools[0].exit.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(report), /Private diagnostic/);
  }
});
