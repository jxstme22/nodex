import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readJupiterPrices, readQuote } from '../src/playbooks/sources.mjs';
import { createGateway } from '../src/gateway.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createPayPerUse, parseRateCard } from '../src/pay-per-use.mjs';
import { createSandbox, SANDBOX_WORLD } from '../src/sandbox.mjs';
import { OFFERED_TOOLS, prepareTool } from '../src/registry.mjs';
import { DESKS, RESEARCH_IDS, deskFor } from '../src/playbook-desks.mjs';
import { compareObservations, observations, RECHECK_ID } from '../src/playbooks/recheck.mjs';
import { latestObservation, previousSnapshot, listSnapshots } from '../src/run-history.mjs';
import { cardModel } from '../src/mcp-app-card.mjs';

const args = new Map(SANDBOX_WORLD.playbookExamples.map(row => [row.toolId, row.arguments]));
const question = args.get(RECHECK_ID);
const access = Object.fromEntries(['solana','coingecko','raydium','jupiter'].map(name => [name,{name,enabled:true,configured:true}]));

function fixture(t) {
  const store = new GatewayStore(':memory:', { allowTestKeys: true });
  t.after(() => store.close());
  function workspace(name) {
    const { session } = store.createRegisteredAccount({name, email:name+'@example.test',passwordHash:'test',monthlyLimit:2000});
    const key = (mode, scopes) => 'Bearer ' + store.createIntegrationKey(session.id, { label:name,mode,scopes }).token;
    return {id:session.id, sandbox:key('test'), live:key('live'), restricted:key('test',['playbooks:run'])};
  }
  const sandbox = createSandbox();
  const gateway = createGateway({store,client:sandbox.clientForRun(),access});
  const rateCard = parseRateCard(readFileSync(new URL('../config/rate-card-v1.json',import.meta.url),'utf8'));
  const billing = createPayPerUse({store,gateway,sandbox,rateCard});
  return {store,billing,rateCard, a:workspace('DeskA'), b:workspace('DeskB')};
}

test('each free catalog entry has exactly one desk, an example and a rendering',async t=>{
  const { a,billing,store } = fixture(t);
  const ids = OFFERED_TOOLS.map(tool=>tool.id).sort();
  assert.deepEqual(DESKS.flatMap(d=>d.tools.map(k=>'pb.solana.'+k)).sort(),ids);
  assert.deepEqual([...args.keys()].sort(),ids);
  for (const id of RESEARCH_IDS) {
    assert.ok(deskFor(id));
    const input = {toolId:id,arguments:args.get(id),maxCostMicros:0};
    const {run} = await billing.runPlaybook(a.sandbox,'research-'+id,input);
    assert.equal(run.billing.chargedMicros,0);
    assert.equal(run.result.data.status,'complete',id);
    assert.equal(run.result.data.playbook.id,id);
    assert.ok(run.result.data.checks.some(c=>c.agree===true),id);
    assert.ok(new Set(run.result.data.coverage.filter(c=>c.status==='success').map(c=>c.provider)).size>=2,id);
    const model = cardModel({structuredContent:{run}});
    assert.ok(model.view.headline && model.view.metrics.length && model.view.sections.length,id);
    assert.notEqual(model.grade?.label,'Low risk',id);
    if (id.endsWith('.check_call')) {
      const [sale,pools] = model.view.prompts;
      assert.ok(sale.prompt.includes(input.arguments.amountRaw) && sale.prompt.includes(input.arguments.query));
      assert.ok(pools.prompt.includes(input.arguments.query));
    }
    if (id.endsWith('.lp_session')) assert.ok(model.view.prompts[0].prompt.includes(input.arguments.wallet));
    const again = await billing.runPlaybook(a.sandbox,'research-'+id,input);
    assert.equal(again.replayed,true);
    assert.equal(again.run.id,run.id);
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM gateway_calls').get().n,0);
});

test('repeat runs use only the same question, workspace, version and mode',async t=>{
  const {a,b,store,billing,rateCard} = fixture(t);
  const fixed = new Date();
  store.now = () => fixed;
  const check = (auth,id,input=question) => billing.runPlaybook(auth,id,{toolId:RECHECK_ID,arguments:input});
  const first = await check(a.sandbox,'start');
  assert.equal(first.run.result.data.summary.comparison,'baseline');
  const second = await check(a.sandbox,'repeat');
  assert.equal(second.run.result.data.summary.comparison,'unchanged');
  assert.equal(second.run.result.data.summary.previousRunId,first.run.id);
  const [newest,oldest] = listSnapshots(store,a.id);
  assert.equal(newest.runId,second.run.id);
  assert.equal(oldest.runId,first.run.id);
  assert.equal(previousSnapshot(store,a.id,newest).runId,first.run.id);
  assert.equal(latestObservation(store,a.id,false,question),null);
  assert.equal(latestObservation(store,b.id,true,question),null);
  assert.equal((await check(b.sandbox,'start')).run.result.data.summary.comparison,'baseline');
  const different = {...question,arguments:{tokenAddress:'So11111111111111111111111111111111111111112'}};
  assert.equal(latestObservation(store,a.id,true,different),null);
  const direct = await billing.runPlaybook(a.sandbox,'direct',{toolId:question.playbookId,arguments:{format:'compact',...question.arguments}});
  const follow = await check(a.sandbox,'again');
  assert.equal(follow.run.result.data.summary.previousRunId,direct.run.id);
  store.db.prepare("UPDATE gateway_playbook_snapshots SET digest_json=json_set(digest_json,'$.version',99) WHERE run_id=?").run(follow.run.id);
  assert.equal((await check(a.sandbox,'version')).run.result.data.summary.comparison,'baseline');
  await assert.rejects(async()=>check(a.restricted,'start'), {code:'INSUFFICIENT_SCOPE'});
  await assert.rejects(async()=>check(a.restricted,'forbidden'), {code:'INSUFFICIENT_SCOPE'});
  const quote = billing.quote(a.sandbox,{toolId:RECHECK_ID,arguments:question});
  rateCard.prices.set(question.playbookId,1);
  assert.equal((await check(a.sandbox,'start')).run.id,first.run.id);
  await assert.rejects(async()=>billing.run(a.sandbox,'changed-price',{quoteId:quote.id,arguments:question}),{code:'INVALID_ARGUMENT'});
  await assert.rejects(async()=>check(a.sandbox,'paid'),{code:'INVALID_ARGUMENT'});
});

test('recheck rejects recursion, one-time actions, non-Playbooks, nested full and invalid inputs',()=>{
  for (const playbookId of [RECHECK_ID,'pb.solana.guard','pb.solana.tx_preflight','pb.solana.transfer_preflight','jup.price']) {
    assert.throws(()=>prepareTool(RECHECK_ID,{playbookId,arguments:{}}),{code:'INVALID_ARGUMENT'});
  }
  for (const input of [null,'input',[], {...question.arguments,format:'full'}]) {
    assert.throws(()=>prepareTool(RECHECK_ID,{...question,arguments:input}),{code:'INVALID_ARGUMENT'});
  }
  assert.throws(()=>prepareTool(RECHECK_ID,{...question,arguments:{}}),{code:'INVALID_TOKEN_ADDRESS'});
  const direct = prepareTool(question.playbookId,question.arguments);
  const repeated = prepareTool(RECHECK_ID,question);
  assert.equal(repeated.maxProviderCalls,direct.maxProviderCalls);
  assert.deepEqual(repeated.requirements,direct.requirements);
});

test('recheck compares numbers and coverage without saving raw payloads',()=>{
  const obs = (status, spotUsd) => observations({status,summary:{market:{spotUsd},pools:{}},details:{private:'hidden'}});
  const before=obs('complete',1), after=obs('partial',0);
  assert.deepEqual(compareObservations(before,after),[
    {label:'Coverage',before:'complete',after:'partial'},{label:'Spot USD',before:'1',after:'0'},
  ]);
  assert.equal(JSON.stringify(before).includes('hidden'),false);
  const prices = amount => observations({summary:{prices:{coingecko:amount,jupiter:amount},spreadPct:0}});
  assert.equal(compareObservations(prices(1),prices(2)).length,2);
});

test('the repeat subject remains fixed after preparing the original request',async ()=>{
  const input = structuredClone(question);
  const prepared = prepareTool(RECHECK_ID,input);
  input.arguments.tokenAddress='changed';
  const {data} = await prepared.run(createSandbox().clientForRun());
  assert.deepEqual(data.subject,question);
});

test('missing and malformed optional Jupiter data stay distinct from a valid empty price list',async ()=>{
  const toolId = 'pb.solana.fees_vs_hold';
  const empty = {jupiter:{}};
  assert.equal((await readJupiterPrices(empty,[],toolId)).coverage.status,'skipped');
  assert.equal((await readQuote(empty,{},toolId)).coverage.status,'skipped');
  const client = prices => ({jupiter:{ getPrices:async()=>({data:{prices}}) }});
  for (const invalid of [null,{},[{}],[null]]) {
    const price = await readJupiterPrices(client(invalid),[],toolId);
    assert.equal(price.coverage.error,'JUPITER_INVALID_RESPONSE');
    assert.equal(price.data,null);
  }
  assert.equal((await readJupiterPrices(client([]),[],toolId)).data.size,0);
});
