import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/errors.mjs';
import { WSOL } from '../src/solana-programs.mjs';
import { DLMM_PLAYBOOKS } from '../src/playbooks/dlmm.mjs';
import { binArrayAddress, decodeBinArray, decodeDlmmPair, decodeDlmmPosition, readBins, solPair } from '../src/playbooks/dlmm-state.mjs';
import { modelScenarios } from '../src/playbooks/dlmm-scenarios.mjs';
import { readFlow, quoteExit } from '../src/playbooks/dlmm-sources.mjs';
import { SANDBOX_DLMM_PAIR, withDlmmSandbox } from '../src/playbooks/dlmm-sandbox.mjs';
import captured from './fixtures/dlmm-position.json' with { type: 'json' };

const [finder, compare, reset, trade] = DLMM_PLAYBOOKS;
const sandbox = () => withDlmmSandbox({ solana: {}, jupiter: { configured: true } });
const run = async (tool, input = tool.examples[0], client = sandbox()) => (await tool.prepare(input)(client)).data;
const poolAddress = SANDBOX_DLMM_PAIR.address;
const pair = decodeDlmmPair(SANDBOX_DLMM_PAIR);
const opts = { capitalSol: 5, widthPct: 2, movePct: 10, costBps: 100 };
const records = captured.accounts.map(a => ({ ...a, executable: false, exists: true, data: Buffer.from(a.bytes, 'base64') }));
const [poolRecord, positionRecord] = records;
const map = new Map(records.map(a => [a.address, a]));
const calypso = solPair(decodeDlmmPair(poolRecord), map);
const position = decodeDlmmPosition(positionRecord);

test('Classic DLMM mainnet pair, signed negative bin array PDA and PositionV2 inventory from one confirmed slot', () => {
  assert.equal(captured.slot, 480496254);
  assert.equal(pair.activeId, -1522);
  assert.equal(pair.baseFeeBps, 20);
  assert.equal(pair.snapshotFeeBps, 20.36262);
  assert.equal(calypso.activeId, -242);
  assert.equal(calypso.binStep, 160);
  assert.equal(calypso.tokenDecimals, 6);
  assert.equal(position.poolAddress, poolRecord.address);
  assert.equal(position.lowerBin, -275);
  assert.equal(position.upperBin, -217);
  assert.equal(position.shares.filter(v => v > 0n).length, 59);
  const bins = readBins(calypso, map, position);
  assert.equal(bins.size, 70);
  assert.equal(binArrayAddress(poolRecord.address, -4), records[4].address);
  const current = modelScenarios(calypso, bins, opts, position);
  assert.equal(current.currentSol, 5.64175333);
  assert.equal(current.currentToken, 53752.514922);
  assert.equal(current.inventoryBasis, 'position_shares');
  assert.equal(current.capitalSol, 6.7955292349);
  assert.equal(current.options[0].flatSol, current.options[2].flatSol);
  assert.ok(current.resetFeesToMatchWaitSol.flatSol > 0);
  assert.equal(modelScenarios(calypso, bins, opts, { ...position, lockReleasePoint: 1n }), null);
  bins.delete(position.lowerBin);
  assert.equal(modelScenarios(calypso, bins, opts, position), null);
});

test('Reject forged or truncated accounts, invalid position extents and crossed pool identities', () => {
  for (const extra of [{ owner: WSOL }, { exists: false }, { executable: true }, { data: Buffer.alloc(904) },
    { data: SANDBOX_DLMM_PAIR.data.subarray(0, 150) }]) {
    assert.equal(decodeDlmmPair({ ...SANDBOX_DLMM_PAIR, ...extra }), null);
  }
  const data = Buffer.from(positionRecord.data);
  data.writeInt32LE(position.lowerBin + 70, 7916);
  assert.equal(decodeDlmmPosition({ ...positionRecord, data }), null);
  assert.equal(decodeBinArray(records[4], poolAddress, -4), null);
  assert.equal(decodeBinArray(records[4], poolRecord.address, -3), null);
  assert.equal(decodeBinArray({ ...records[4], address: WSOL }, poolRecord.address, -4), null);
  assert.equal(solPair(decodeDlmmPair(poolRecord), new Map()), null);
});

test('Reset reads all PositionV2 shares and the pair again in the same batch before pricing inventory', async () => {
  const base = sandbox();
  const market = (await base.get('/onchain/networks/solana/pools/' + poolAddress, {}, { toolId: reset.id })).data.data;
  market.id = 'solana_' + poolRecord.address;
  market.attributes.address = poolRecord.address;
  market.attributes.base_token_price_quote_token = String(calypso.spot);
  market.relationships.base_token.data.id = 'solana_' + calypso.tokenAddress;
  const batches = [];
  const client = {
    ...base,
    async get(path) { return { data: { data: path.endsWith('/trades') ? [] : market }, meta: {} }; },
    solana: {
      async getAccounts(addresses, { length }) {
        batches.push(addresses);
        const accounts = addresses.map(address => {
          const r = map.get(address);
          return r ? { ...r, data: r.data.subarray(0, length) } : { address, exists: false };
        });
        return { data: { slot: captured.slot, accounts }, meta: {} };
      },
    },
  };
  const args = { poolAddress: poolRecord.address, positionAddress: positionRecord.address };
  const report = await run(reset, args, client);
  assert.equal(report.status, 'complete');
  assert.equal(report.summary.inventoryBasis, 'position_shares');
  assert.equal(report.summary.currentToken, 53752.514922);
  assert.equal(report.summary.currentTokenRaw, '53752514922');
  assert.equal(report.summary.pools[0].slot, captured.slot);
  assert.equal(report.summary.pools[0].exit.tokenRaw, '53752514922');
  assert.equal(batches.length, 2);
  assert.deepEqual(new Set(batches[1]), new Set(map.keys()));
  assert.equal((await run(reset, { ...args, positionAddress: WSOL }, client)).status, 'no_data');
});

test('Position sale probes keep atomic units beyond display precision and reject unusable minimums', async () => {
  const exact = '111111111111111111';
  const client = { jupiter: { async getQuote(request) {
    assert.equal(request.amount, exact);
    return { data: { ...request, outAmount: '12345', otherAmountThreshold: '12000' } };
  } } };
  const sale = await quoteExit(client, reset.id, calypso, 111111111111, 'sale', exact);
  assert.equal(sale.quote.tokenRaw, exact);
  assert.equal(sale.quote.status, 'quoted');
  for (const minimum of ['0', '12500']) {
    client.jupiter.getQuote = async request => ({ data: { ...request, outAmount: '12345', otherAmountThreshold: minimum } });
    const unusable = await quoteExit(client, reset.id, calypso, 111111111111, 'sale', exact);
    assert.equal(unusable.quote.status, 'unavailable');
  }
});

test('All four examples use isolated, bounded source calls, signal coverage and serializable compact/full results', async () => {
  for (const tool of DLMM_PLAYBOOKS) {
    const data = await run(tool);
    assert.equal(data.status, 'complete');
    assert.equal(data.playbook.id, tool.id);
    assert.ok(data.checks.every(c => c.agree === true));
    assert.deepEqual(new Set(data.coverage.map(c => c.provider)), new Set(['coingecko', 'solana', 'jupiter']));
    assert.ok(data.coverage.length <= tool.maxProviderCalls);
    assert.equal(data.details, undefined);
    const full = await run(tool, { ...tool.examples[0], format: 'full' });
    assert.deepEqual(full.summary, data.summary);
    assert.equal(full.details.markets[0].poolAddress, poolAddress);
    assert.ok(full.summary.highlights.length >= 3);
    assert.doesNotThrow(() => JSON.stringify(full));
    assert.throws(() => tool.prepare({ ...tool.examples[0], action: 'deposit' }), { code: 'INVALID_ARGUMENT' });
  }
});

test('Fee scanner ranks per-pool windows and separates indicative base fees from quotes and inventory', async () => {
  const report = await run(finder, { tokenAddress: pair.mintX });
  const p = report.summary.pools[0];
  assert.equal(p.twoWayWindows, 3);
  assert.equal(p.windows.length, 3);
  assert.equal(p.priceCrossingProxy, 17);
  assert.equal(p.swaps, 18);
  assert.ok(Math.abs(p.volumeUsd * 0.002 - p.baseFeeEstimateUsd) < 1e-6);
  assert.equal(p.activeLiquiditySol, 0.7749785212);
  assert.equal(p.exit.status, 'quoted');
  assert.ok(p.exit.minimumSol < p.exit.solOut);
  const none = await run(finder, { tokenAddress: poolAddress });
  assert.equal(none.status, 'no_data');
  assert.equal(none.checks[0].agree, null);
});

test('A capped trade page, duplicate, future and incorrect token do not create unwarranted turnover', async () => {
  const market = { poolAddress, tokenAddress: pair.mintX };
  const client = sandbox();
  const toolId = finder.id;
  const payload = await client.get('/onchain/networks/solana/pools/' + poolAddress + '/trades', {}, { toolId });
  const sample = payload.data.data[0];
  const missing = { ...sample, id: 'mismatch', attributes: { ...sample.attributes, to_token_address: poolAddress } };
  const future = { ...sample, id: 'future', attributes: { ...sample.attributes, block_timestamp: '2099-01-01T00:00:00Z' } };
  payload.data.data = [sample, sample, missing, future, ...Array.from({ length: 296 }, (_, i) => ({ ...sample, id: 'swap-' + i }))];
  const { flow } = await readFlow({ get: () => payload }, toolId, market, { ...pair, spot: 0.00004 }, 0);
  assert.equal(flow.swaps, 297);
  assert.equal(flow.omitted, 3);
  assert.equal(flow.truncated, true);
  assert.equal(flow.priceCrossingProxy, 0);
  payload.data.data = ['0', '1e308', '-9', null].map((value, i) =>
    ({ ...sample, id: 'invalid-' + i, attributes: { ...sample.attributes, volume_in_usd: value } }));
  const invalid = (await readFlow({ get: () => payload }, toolId, market, pair, 0)).flow;
  assert.equal(invalid.omitted, 4);
  assert.equal(invalid.swaps, 0);
  assert.equal(invalid.baseFeeEstimateUsd, 0);
});

test('Even extreme moves and fees fund every entry from the same budget and keep unlevered proceeds nonnegative', async () => {
  const input = { poolAddress, capitalSol: 1, movePct: 95, costBps: 3000 };
  const comparison = (await run(trade, input)).summary;
  const spot = comparison.options[1];
  assert.equal(spot.flatSol, 0.49);
  assert.equal(spot.downSol, 0.0245);
  assert.equal(spot.upSol, 0.9555);
  const report = (await run(compare, input)).summary;
  for (const r of report.ranges) {
    const marked = r.sol + r.token * report.pools[0].priceSol;
    assert.ok(Math.abs(marked + r.swapSol * 0.3 - 1) < 1e-8);
    assert.ok(r.downSol >= 0 && r.downSol <= r.flatSol && r.flatSol <= r.upSol);
  }
  for (const lowerBin of [-1570, -1500]) {
    const replay = (await run(reset, { ...input, lowerBin, upperBin: lowerBin + 4 })).summary;
    assert.ok(replay.options.every(o => o.downSol >= 0 && o.flatSol <= 1));
    assert.equal(replay.options[1].swapDirection, lowerBin < pair.activeId ? 'buy' : 'sell');
  }
});

test('Range comparison uses equal budgets, one-sided waiting and bounded effective widths', async () => {
  const { summary } = await run(compare, { poolAddress, ...opts, costBps: 0 });
  assert.deepEqual(summary.ranges.map(r => r.shape), ['Spot', 'Curve', 'Bid-Ask', 'Narrow', 'Wide', 'SOL only']);
  const [spot, curve, edges, narrow, wide, wait] = summary.ranges;
  for (const r of summary.ranges) {
    assert.equal(r.flatSol, opts.capitalSol);
    assert.ok(r.aboveRangeSol > 0 && r.belowRangeToken > 0);
    assert.ok(Math.abs(r.sol + r.token * summary.pools[0].priceSol - opts.capitalSol) < 1e-7);
  }
  assert.equal(wait.token, 0);
  assert.equal(wait.active, false);
  assert.equal(wait.upSol, opts.capitalSol);
  assert.ok(curve.activeWeightPct > spot.activeWeightPct && spot.activeWeightPct > edges.activeWeightPct);
  assert.ok(wide.widthPct > narrow.widthPct);
  const capped = await run(compare, { poolAddress, widthPct: 50 });
  assert.equal(capped.summary.widthCapped, true);
  assert.ok(capped.summary.ranges.every(r => r.upperBin - r.lowerBin < 70));
});

test('Reversed SOL/X orientation places waiting SOL on the correct side', () => {
  const reversed = solPair({ ...calypso, mintX: WSOL, mintY: calypso.mintX, activeId: 242 }, map);
  assert.ok(Math.abs(reversed.spot - calypso.spot) < 1e-15);
  const bins = new Map([[242, { x: 5000000000n, y: 11000000000n, supply: 1n }]]);
  const waiting = modelScenarios(reversed, bins, opts).ranges.at(-1);
  assert.equal(waiting.token, 0);
  assert.equal(waiting.sol, opts.capitalSol);
  assert.ok(waiting.lowerBin > reversed.activeId);
  assert.ok(waiting.downSol < opts.capitalSol);
});

test('Recenter and trade comparisons retain an unambiguous SOL baseline and true out-of-range state', async () => {
  const resetResult = await run(reset, { poolAddress, lowerBin: -1510, upperBin: -1500 });
  const current = resetResult.summary;
  assert.equal(current.inRange, false);
  assert.equal(current.currentSol, 0);
  assert.equal(current.reentryBins, 12);
  assert.ok(current.reentryMovePct > 0);
  assert.equal(current.options[1].swapDirection, 'sell');
  const tradeResult = await run(trade, { poolAddress, ...opts, costBps: 0 });
  const [pass, buy, provide] = tradeResult.summary.options;
  assert.equal(pass.flatSol, 5);
  assert.equal(buy.downSol, 4.5);
  assert.equal(buy.upSol, 5.5);
  assert.equal(provide.flatSol, 5);
  assert.ok(tradeResult.summary.lpFeesToMatchSpotSol.upSol > 0);
});

test('Mismatches or unavailable providers withhold unverified models and distinguish unavailable quotes from no route', async () => {
  const base = sandbox();
  const wrong = await run(compare, { poolAddress }, { ...base, async get(...args) {
    const r = await base.get(...args);
    r.data.data.attributes.base_token_price_quote_token = '1';
    return r;
  } });
  assert.equal(wrong.checks[1].agree, false);
  assert.equal(wrong.summary.ranges, undefined);
  assert.equal(wrong.status, 'no_data');
  const missing = await run(trade, { poolAddress }, { ...base, solana: {} });
  assert.equal(missing.status, 'failed');
  const noJupiter = await run(compare, { poolAddress }, { ...base, jupiter: undefined });
  assert.equal(noJupiter.status, 'partial');
  assert.equal(noJupiter.summary.pools[0].exit.status, 'unavailable');
  const noRoute = await run(compare, { poolAddress }, { ...base, jupiter: {
    getQuote: () => { throw new AppError('Missing', { code: 'JUPITER_NO_ROUTE', status: 404 }); },
  } });
  assert.equal(noRoute.status, 'partial');
  assert.equal(noRoute.summary.pools[0].exit.status, 'no_route');
  assert.ok(noRoute.signals.some(s => s.id === 'dlmm_route'));
});

test('Use one inventory source and strictly validate every numerical input and key', () => {
  for (const patch of [{ widthPct: Infinity }, { movePct: null }, { costBps: -1 }, { capitalSol: 0 }, { poolAddress: '1'.repeat(41) }]) {
    assert.throws(() => compare.prepare({ poolAddress, ...patch }), { code: 'INVALID_ARGUMENT' });
  }
  for (const patch of [{}, { lowerBin: -20 }, { upperBin: 12 }, { lowerBin: 20, upperBin: 10 },
    { lowerBin: 0, upperBin: 70 }, { positionAddress: WSOL, capitalSol: 2 }, { positionAddress: WSOL, lowerBin: 0 }]) {
    assert.throws(() => reset.prepare({ poolAddress, ...patch }), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => finder.prepare({ limit: 6 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => finder.prepare({ limit: 1.25 }), { code: 'INVALID_ARGUMENT' });
});
