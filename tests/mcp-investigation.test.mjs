import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAttestor } from '../src/attestations.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createGateway } from '../src/gateway.mjs';
import { planInvestigation, summarizeInvestigation } from '../src/mcp-investigation.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { prepareTool } from '../src/registry.mjs';
import { createSandbox, SANDBOX_WORLD } from '../src/sandbox.mjs';
import { WSOL } from '../src/solana-programs.mjs';

const example = id => SANDBOX_WORLD.playbookExamples.find(row => row.toolId === 'pb.solana.' + id).arguments;
const { wallet } = example('lp_session');
const { walletAddress, tokenAddress } = example('replay_trade');
const lp = { wallets:[wallet] };
const trader = { mode:'trader', wallets:[walletAddress], tokenAddress };
const valid = { code:'INVALID_ARGUMENT' };

function fixture(t) {
  const store = new GatewayStore(':memory:', { allowTestKeys: true });
  t.after(() => store.close());
  const { session } = store.createRegisteredAccount({ name:'Investigation', email:'wallets@example.test', passwordHash:'disabled', monthlyLimit:100 });
  const auth = 'Bearer ' + store.createIntegrationKey(session.id, { mode:'test' }).token;
  const sandbox = createSandbox();
  const access = Object.fromEntries(['solana','coingecko','jupiter'].map(name => [name, { name, configured:true, enabled:true }]));
  const gateway = createGateway({ store, client:sandbox.clientForRun(), access });
  const rateCard = parseRateCard(readFileSync(new URL('../config/rate-card-v1.json', import.meta.url),'utf8'));
  const billing = createPayPerUse({ store, gateway, rateCard, sandbox, attestor:createAttestor() });
  return async args => {
    const plan = planInvestigation(args);
    const runs = [];
    for (const step of plan.steps) {
      const { run } = await billing.runPlaybook(auth, crypto.randomUUID(), { ...step, maxCostMicros:0 });
      assert.equal(run.mode, 'test');
      assert.equal(run.billing.chargedMicros, 0);
      assert.equal(run.usage.attemptedProviderCalls, 0);
      assert.ok(run.attestation.signature);
      runs.push(run);
    }
    return { plan, runs, report:summarizeInvestigation(plan, runs) };
  };
}

test('wallet research rejects malformed or ambiguous input before planning a call', () => {
  for (const value of [undefined, null, [], {}, {wallets:[]}, {wallets:[wallet,wallet]},
    {wallets:Array(6).fill(wallet)}, {wallets:['1'.repeat(33)]}, {wallets:[wallet + ' ']},
    {...lp, mode:'copy'}, {...lp, tokenAddress}, {...lp, limit:9}, {...lp, limit:0.5},
    {...lp, delaySeconds:0}, {...lp, delaySeconds:'60'}, {...lp, delaySeconds:3601},
    {...lp, format:'full'}, {...lp, toolId:'pb.solana.guard'}, {...lp, mode:'trader'},
    {...trader, tokenAddress:WSOL}, {...trader, poolAddress:wallet}]) {
    assert.throws(() => planInvestigation(value), valid);
  }
});

test('plans have bounded provider cost and only call the requested read-only Playbooks', () => {
  const wallets = [wallet, walletAddress, tokenAddress, WSOL, '1'.repeat(32)];
  for (const [args, bound, id] of [[lp,210,'lp_session'],[trader,175,'replay_trade']]) {
    const plan = planInvestigation({ ...args, wallets });
    assert.equal(plan.steps.length, 10);
    assert.equal(plan.maxProviderCalls, bound);
    let cap = 0;
    plan.steps.forEach(({ toolId, arguments:input }, i) => {
      assert.equal(toolId, 'pb.solana.' + (i%2 ? 'keep_up' : id));
      assert.equal(input.wallet ?? input.walletAddress, wallets[Math.floor(i/2)]);
      assert.equal(input.limit, 8);
      assert.equal(input.format, undefined);
      cap += prepareTool(toolId, input).maxProviderCalls;
    });
    assert.equal(cap, bound);
    assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan);
  }
});

test('five-wallet comparisons keep signed receipts separate when only one has usable history', async t => {
  const research = fixture(t);
  for (const question of [lp, trader]) {
    const wallets = [...question.wallets, tokenAddress, WSOL, '1'.repeat(32), '11111111111111111111111111111112'];
    const { report, runs } = await research({ ...question, wallets });
    assert.equal(report.status, 'partial');
    assert.equal(report.wallets[0].status, 'complete');
    assert.deepEqual(report.wallets.map(w => w.wallet), wallets);
    const ids = report.wallets.flatMap(w => w.receipts.map(r => r.runId));
    assert.equal(new Set(ids).size,10);
    assert.deepEqual(ids, runs.map(run => run.id));
    assert.ok(report.wallets.slice(1).every(w => w.status !== 'complete' && !w.comparison));
  }
});

test('LP research correlates the signed session benchmark and a custom timing window', async t => {
  const { report, runs } = await fixture(t)({ ...lp, delaySeconds:130 });
  assert.equal(report.status, 'complete');
  const [row] = report.wallets;
  assert.deepEqual(row.receipts.map(x => x.runId), runs.map(r => r.id));
  assert.equal(row.session.inspected, 4);
  assert.equal(row.session.positionsObserved, 2);
  assert.equal(row.session.quickReopens, 1);
  assert.deepEqual(row.session.openingPatterns.map(({bins,shape,fundingSide,openings}) =>
    [bins, shape, fundingSide, openings]), [[41,'spot','X',1],[41,'spot','Y',1]]);
  assert.ok(row.session.positions.every(p => p.shape === 'spot' && p.vaultsReconciled && p.completeHistory));
  assert.equal(row.comparison.vsHoldUsd, -0.00653212);
  assert.equal(row.comparison.claimedFeesUsd, 0.2199494);
  assert.deepEqual(row.timing, {seconds:130, stillOpen:1, closed:1, unknown:0});
  assert.doesNotMatch(JSON.stringify(report), /fundingSignature|signature|attestation|cnk_|providerKeys/);
});

test('LP pool filters, truncated histories, standalone pricing and no-data stay distinct', async t => {
  const run = fixture(t);
  const { report:full } = await run(lp);
  const poolAddress = full.wallets[0].session.positions[0].pool;
  const { plan, report } = await run({ wallets:[wallet, WSOL], poolAddress, limit:2 });
  assert.equal(plan.steps[0].arguments.pool, poolAddress);
  assert.equal(plan.steps[1].arguments.poolAddress, poolAddress);
  assert.equal(report.status, 'partial');
  const [bounded, missing] = report.wallets;
  assert.equal(bounded.session.truncated, true);
  assert.equal(bounded.comparison, null);
  assert.equal(bounded.standalone.length, 1);
  assert.ok(report.notes.some(note => note.includes('Do not sum')));
  assert.equal(missing.status, 'no_data');
  assert.equal(missing.session, undefined);
  assert.equal(missing.timing, null);
  assert.equal(missing.receipts.length, 2);
  assert.ok(missing.gaps.length);
});

test('trader mode shows observed flows, retained units and delayed entries without inferring profit', async t => {
  const { report } = await fixture(t)(trader);
  const [row] = report.wallets;
  assert.equal(report.status, 'complete');
  assert.equal(report.tokenAddress, tokenAddress);
  assert.equal(row.trade.buys, 2);
  assert.equal(row.trade.sells, 3);
  assert.equal(row.trade.failedAttempts, 1);
  assert.equal(row.trade.remainingRaw, '0');
  assert.equal(row.trade.walletChangeSol, -0.00003);
  assert.equal(row.trade.networkFeesSol, 0.00003);
  assert.deepEqual(row.timing, {seconds:60, stillOpen:1, closed:1, unknown:0});
  assert.equal(row.comparison, undefined);
  assert.equal(row.trade.realizedProfit, undefined);
});

test('unrelated, stale or failed evidence stays out of the requested comparison', async t => {
  const { plan, runs } = await fixture(t)(lp);
  const bad = summarizeInvestigation(plan, [null,{...runs[1],status:'failed',result:{error:'private provider details'}}]);
  assert.equal(bad.status, 'failed');
  assert.equal(bad.wallets[0].timing, null);
  assert.doesNotMatch(JSON.stringify(bad), /private provider/);
  const wrong = structuredClone(runs);
  wrong[0].result.data.subject.wallet = walletAddress;
  const [unrelated] = summarizeInvestigation(plan, wrong).wallets;
  assert.equal(unrelated.status, 'partial');
  assert.equal(unrelated.receipts[0].runId, null);
  assert.equal(unrelated.session, undefined);
  assert.equal(unrelated.comparison, undefined);
  const moved = structuredClone(runs);
  moved[1].result.data.summary.entries[0].position = walletAddress;
  const [changed] = summarizeInvestigation(plan, moved).wallets;
  assert.equal(changed.status, 'partial');
  assert.equal(changed.timing, null);
  assert.ok(changed.gaps.some(gap => gap.includes('Activity changed')));
  assert.equal(changed.session.positionsObserved, 2);
});

test('opening patterns distinguish funding sides and exclude unverified positions', async t => {
  const { plan, runs } = await fixture(t)(lp);
  const positions = runs[0].result.data.summary.positions;
  positions[1].fundingSide = positions[0].fundingSide;
  positions[1].shapeChanged = true;
  const session = () => summarizeInvestigation(plan, runs).wallets[0].session;
  assert.equal(session().openingPatterns[0].openings,2);
  assert.equal(session().openingPatterns[0].laterChanges,1);
  positions[0].vaultsReconciled = false;
  assert.equal(session().openingPatterns[0].openings,1);
  positions[1].completeHistory = false;
  assert.deepEqual(session().openingPatterns,[]);
});

test('a changed trader balance or transfer invalidates the timing join even when buys still match', async t => {
  const { plan, runs } = await fixture(t)(trader);
  for (const change of [{remainingRaw:'100'}, {transfers:1}, {netRaw:'-100'}, {sampledTransactions:7}]) {
    const altered = structuredClone(runs);
    Object.assign(altered[1].result.data.summary.owners[0], change);
    const [row] = summarizeInvestigation(plan, altered).wallets;
    assert.equal(row.status,'partial');
    assert.equal(row.timing,null);
    assert.equal(row.trade.remainingRaw,'0');
    assert.ok(row.gaps.some(g => g.includes('Activity changed')));
  }
});
