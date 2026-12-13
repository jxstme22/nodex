import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { canonicalJson } from '../src/canonical.mjs';
import { createAttestor, persistRunAttestation } from '../src/attestations.mjs';
import { GatewayStore } from '../src/gateway-store.mjs';
import { createEventFeed, EVENTS_EXTENSION } from '../src/mcp-events.mjs';
import { handleMcpHttp } from '../src/mcp-http.mjs';
import { changes } from '../src/mcp-event-signals.mjs';

function fixture(t) {
  let time = Date.now();
  const store = new GatewayStore(':memory:',{now:()=>new Date(time)});
  t.after(()=>store.close());
  const attestor = createAttestor();
  const account = store.createKey({name:'Monitor', monthlyLimit:1000});
  const deps = {
    authorization:'Bearer ' + account.token, catalog:'playbooks',
    authorizeResearch:()=>store.authorize(deps.authorization,'playbooks:run'),
    eventFeed:createEventFeed(store,attestor),
    billing:{getRun(auth,id) {
      const key = store.authorize(auth,'runs:read');
      const run = store.getPaidRun(key.id,id);
      return {...run, ...(run.pricingVersion === 'sandbox' && {mode:'test'}),
        attestation:persistRunAttestation(store,attestor,key.id,run,store.getQuote(key.id,run.quoteId))};
    }},
  };
  function run(usd, {keyId=account.id,hash='a',pricingVersion='free',version=1,signals=[],status='complete',
    toolId='pb.solana.token_safety', subject={tokenAddress:'sample'}, summary={liquidity:{totalUsd:usd,poolsObserved:2}}, coverage=[]}={}) {
    const inputHash=hash.repeat(64);
    const quote=store.createQuote({id:randomUUID(),keyId,toolId,inputHash,maxProviderCalls:1,
      maxCostMicros:0,priceMicros:0,pricingVersion,expiresAt:new Date(time+60000).toISOString()});
    const {run:row}=store.beginPaidRun({keyId,quoteId:quote.id,inputHash,idempotencyKey:randomUUID()});
    const data={playbook:{id:toolId,version},subject,status,signals,summary,coverage};
    store.finishPaidRun({keyId,runId:row.id,status:'complete',chargedMicros:0,httpStatus:200,result:{data},
      persistReceipt:result=>persistRunAttestation(store,attestor,keyId,result,quote)});
    return row.id;
  }
  const seed=run(100);
  const args={name:'token.liquidity_drop',arguments:{runId:seed}};
  const poll=(cursor,opts={})=>deps.eventFeed(deps,{...args,cursor,...opts});
  const rpc=async(method,params={}, {name=params.name,cap=true}={})=>{
    const version='2026-07-28';
    const _meta={'io.modelcontextprotocol/protocolVersion':version,
      'io.modelcontextprotocol/clientInfo':{name:'event-test',version:'1'},
      'io.modelcontextprotocol/clientCapabilities':{extensions:cap?{[EVENTS_EXTENSION]:{}}:{}}};
    const reply=await handleMcpHttp(new Request('http://localhost/mcp',{method:'POST',headers:{
      'mcp-method':method,'mcp-protocol-version':version,accept:'application/json, text/event-stream',
      'content-type':'application/json',...(name?{'mcp-name':name}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...params,_meta}})}),deps);
    return {status:reply.status,...await reply.json()};
  };
  return {deps,store,run,poll,args,rpc,seed,restart(){deps.eventFeed=createEventFeed(store,attestor);},tick(){time+=5000;},now(){return time;}};
}

test('Events HTTP negotiation, names, modes, invalid input and missing capability',async t=>{
  const {rpc,args,deps}=fixture(t);
  const discover=await rpc('server/discover');
  assert.ok(discover.result.capabilities.extensions[EVENTS_EXTENSION]);
  const {events}=(await rpc('events/list')).result;
  assert.equal(events.length,8);
  assert.ok(events.some(e=>e.name==='pool.new_launch' && e.description.includes('pb.solana.launch_triage')));
  const poolFeed=events.find(e=>e.name==='pool.liquidity_drop');
  assert.ok(poolFeed.description.includes('pb.solana.pool_move_explain'));
  assert.deepEqual(poolFeed.inputSchema.required,['runId']);
  assert.equal(poolFeed.inputSchema.properties.thresholdBps.minimum,1);
  assert.equal(poolFeed.inputSchema.properties.thresholdBps.maximum,10000);
  assert.ok(events.filter(e=>e!==poolFeed).every(e=>!Object.hasOwn(e.inputSchema.properties,'thresholdBps')));
  assert.equal((await rpc('events/list',{},{cap:false})).error.code,-32021);
  assert.equal((await rpc('events/poll',args,{name:'wrong'})).status,400);
  assert.equal((await rpc('events/poll',args,{name:null})).error.code,-32020);
  assert.equal((await rpc('events/poll',{...args,name:'unknown'})).error.code,-32023);
  assert.equal((await rpc('events/poll',{...args,maxEvents:0})).error.code,-32602);
  assert.equal((await rpc('events/poll',{...args,arguments:{...args.arguments,extra:1}})).error.code,-32602);
  assert.equal((await rpc('events/poll',{...args,arguments:{...args.arguments,thresholdBps:1}})).error.code,-32602);
  assert.equal((await rpc('events/poll',args)).result.events.length,0);
  deps.authorizeResearch=()=>{throw Error('expired')};
  assert.equal((await rpc('events/poll',args)).error.code,-32024);
  deps.eventFeed=null;
  assert.ok(!(await rpc('server/discover')).result.capabilities.extensions[EVENTS_EXTENSION]);
});

const BONK='DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const SOL='So11111111111111111111111111111111111111112';
const pool='BW6QDjTJVoAZ54niFH7Wr7fcKBWcx6VHpmESXJ8FguUp';
const iso=time=>new Date(time).toISOString();

test('Pool liquidity threshold applies per cursor and preserves the V1 default cursor and evidence',async t=>{
  const {deps,rpc,run,tick,now,restart}=fixture(t);
  const snapshot=reserveUsd=>run(null,{
    toolId:'pb.solana.pool_move_explain',
    subject:{network:'solana',poolAddress:pool,lookbackHours:1,before:iso(now())},
    summary:{pool:{baseTokenAddress:BONK,quoteTokenAddress:SOL,reserveUsd}},
    coverage:[{id:'coingecko_pool',status:'success',fetchedAt:iso(now())}],
  });
  const runId=snapshot(100);
  const name='pool.liquidity_drop';
  const poll=(thresholdBps,cursor)=>rpc('events/poll',{name,arguments:{runId,thresholdBps},cursor});
  for (const rejected of [0,-1,10001,1.5,'1',null]) {
    assert.equal((await poll(rejected)).error.code,-32602);
  }
  const owner=deps.authorizeResearch();
  const oldDigest=createHmac('sha256',deps.authorization)
    .update(canonicalJson(['nodex.events.v1',owner.id,owner.integrationKeyId ?? null,'live',name,runId,runId]))
    .digest('base64url');
  const {result:low}=await poll(1);
  const {result:medium}=await poll(2);
  assert.equal((await poll(2000)).result.cursor,runId+'.'+oldDigest);
  assert.equal((await poll()).result.cursor,runId+'.'+oldDigest);
  assert.notEqual(low.cursor,medium.cursor);
  assert.equal((await poll(2,low.cursor)).error.code,-32602);
  assert.equal((await poll(undefined,low.cursor)).error.code,-32602);
  tick();
  const small=snapshot(99.99);
  tick();
  snapshot(99.99);
  tick();
  snapshot(100);
  tick();
  const large=snapshot(80);
  restart();
  const {result:events}=await poll(1,low.cursor);
  assert.deepEqual(events.events.map(e=>e.eventId),[small,large]);
  assert.equal(events.events[0].data.evidence.dropPct,0.01);
  assert.equal(events.events[0].data.evidence.thresholdBps,1);
  assert.deepEqual((await poll(2,medium.cursor)).result.events.map(e=>e.eventId),[large]);
  const {result:legacy}=await poll(undefined,runId+'.'+oldDigest);
  assert.deepEqual(legacy.events.map(e=>e.eventId),[large]);
  assert.ok(!Object.hasOwn(legacy.events[0].data.evidence,'thresholdBps'));
  assert.deepEqual((await poll(1,events.cursor)).result.events,[]);
});

test('Pool Move uses the same pool and later source fetch across rolling cutoffs',async t=>{
  const {rpc,run,tick,now}=fixture(t);
  const snapshot=(reserveUsd,{fetchedAt=iso(now()),hash='a',quoteTokenAddress=SOL,status='success'}={})=>run(null,{
    toolId:'pb.solana.pool_move_explain',hash,status:'partial',
    subject:{network:'solana',poolAddress:pool,lookbackHours:6,before:iso(now())},
    summary:{pool:{baseTokenAddress:BONK,quoteTokenAddress,reserveUsd}},
    coverage:[{id:'coingecko_pool',status,fetchedAt}],
  });
  const before=snapshot(100);
  const args={name:'pool.liquidity_drop',arguments:{runId:before}};
  const {result:baseline}=await rpc('events/poll',args);
  const oldTime=iso(now());
  tick();
  snapshot(40,{fetchedAt:oldTime});
  tick();
  snapshot(100);
  tick();
  snapshot(60,{hash:'b'});
  const after=snapshot(80);
  tick();
  snapshot(2,{status:'failed'});
  tick();
  snapshot(1,{quoteTokenAddress:pool});
  const {result:batch}=await rpc('events/poll',{...args,cursor:baseline.cursor});
  assert.deepEqual(batch.events.map(e=>e.eventId),[after]);
  assert.deepEqual(batch.events[0].data.evidence,{
    poolAddress:pool,baseTokenAddress:BONK,quoteTokenAddress:SOL,fromUsd:100,toUsd:80,dropPct:20,
    source:'CoinGecko',fetchedAt:iso(now()-10000),
  });
  assert.deepEqual((await rpc('events/poll',{...args,cursor:batch.cursor})).result.events,[]);
});

test('Launch Triage can follow an empty scan and delivers only newly created shortlisted pools',async t=>{
  const {rpc,run,tick,now}=fixture(t);
  const scan=(shortlist,status='partial')=>run(null,{
    toolId:'pb.solana.launch_triage',status,subject:{network:'solana',policy:{focus:'balanced'}},summary:{shortlist},
  });
  const seed=scan([],'no_data');
  const args={name:'pool.new_launch',arguments:{runId:seed}};
  const {result:baseline}=await rpc('events/poll',args);
  const entry={poolAddress:pool,baseToken:{address:BONK},name:'BONK/SOL',dex:'Raydium',liquidityUsd:4500,riskLevel:'elevated'};
  const launch={...entry,createdAt:iso(now()+1000)};
  const older={...entry,poolAddress:SOL,createdAt:iso(now()-1000)};
  tick();
  const landed=scan([older,launch,launch,{...entry,poolAddress:BONK,createdAt:iso(now()+1)}]);
  tick();
  scan([older,launch]);
  const {result:batch}=await rpc('events/poll',{...args,cursor:baseline.cursor});
  assert.equal(batch.truncated,false);
  assert.deepEqual(batch.events.map(e=>e.eventId),[landed]);
  assert.deepEqual(batch.events[0].data.evidence.pools,[{
    poolAddress:pool,tokenAddress:BONK,createdAt:launch.createdAt,name:entry.name,
    dex:entry.dex,liquidityUsd:entry.liquidityUsd,riskLevel:entry.riskLevel,
  }]);
});

test('poll starts now, orders simultaneous settlements, deduplicates after restart and isolates exact questions',t=>{
  const {poll,run,store,restart}=fixture(t);
  const last=run(80);
  const {cursor,events}=poll(null);
  assert.deepEqual(events,[]);
  run(1,{hash:'b'});
  run(1,{keyId:store.createKey({name:'Other',monthlyLimit:50}).id});
  run(1,{pricingVersion:'sandbox'});
  const first=run(64);
  const second=run(32);
  const page=poll(cursor,{maxEvents:1});
  assert.equal(page.events[0].data.previousRunId,last);
  assert.equal(page.events[0].data.evidence.dropPct,20);
  assert.equal(page.events[0].eventId,first);
  assert.ok(page.hasMore);
  restart();
  assert.deepEqual(page,poll(cursor,{maxEvents:1}));
  const rest=poll(page.cursor);
  assert.equal(rest.events[0].eventId,second);
  assert.equal(rest.hasMore,false);
  assert.deepEqual(poll(rest.cursor).events,[]);
});

test('reject changed subscription, credential, foreign seed, omitted or corrupted result',t=>{
  const {poll,run,store,deps}=fixture(t);
  const {cursor}=poll();
  assert.throws(()=>poll(cursor,{name:'playbook.completed'}),{code:-32602});
  assert.throws(()=>poll(cursor+'x'),{code:-32602});
  const keyId=store.createKey({name:'Other',monthlyLimit:50}).id;
  assert.throws(()=>poll(null,{arguments:{runId:run(10,{keyId})}}),{code:-32024});
  assert.throws(()=>poll(null,{arguments:{runId:run(10,{pricingVersion:'sandbox'})}}),{code:-32024});
  const auth=deps.authorizeResearch;
  deps.authorizeResearch=()=>({...auth(),integrationKeyId:'other'});
  assert.throws(()=>poll(cursor),{code:-32602});
  deps.authorizeResearch=()=>({...auth(),scopes:['playbooks:run']});
  assert.throws(()=>poll(cursor),{code:-32024});
  deps.authorizeResearch=auth;
  run(50);
  const read=deps.billing.getRun;
  deps.billing.getRun=(...args)=>({...read(...args),resultOmitted:true});
  assert.throws(()=>poll(cursor),{code:-32024});
  deps.billing.getRun=(...args)=>{const r=read(...args);r.result.data.summary={};return r;};
  assert.throws(()=>poll(cursor),{code:-32024});
});

test('age bound, version gap and quiet observations advance the cursor',t=>{
  const {poll,run,tick}=fixture(t);
  const {cursor}=poll();
  run(50); tick();
  run(20,{version:2});
  run(19,{version:2});
  const end=run(10,{version:2});
  const result=poll(cursor,{maxAgeMs:1000});
  assert.equal(result.truncated,true);
  assert.deepEqual(result.events.map(e=>e.eventId),[end]);
  assert.equal(poll(result.cursor).truncated,false);
});

test('no data and retention reset the comparison without a false liquidity alert',t=>{
  const {poll,run,store}=fixture(t);
  const before=poll();
  run(0,{status:'no_data'});
  const prior=run(20);
  const gap=poll(before.cursor);
  assert.ok(gap.truncated);
  assert.deepEqual(gap.events,[]);
  store.db.prepare('UPDATE gateway_paid_runs SET result_omitted=1,result_json=NULL WHERE id=?').run(prior);
  run(10);
  const expired=poll(gap.cursor);
  assert.ok(expired.truncated);
  assert.deepEqual(expired.events,[]);
  const fresh=run(5);
  assert.deepEqual(poll(expired.cursor).events.map(e=>e.eventId),[fresh]);
});

test('new warnings count once, escalations again, and quiet scans stay bounded',t=>{
  const {poll,run}=fixture(t);
  const opts={name:'playbook.warning'};
  const {cursor}=poll(null,opts);
  for(let i=0;i<26;i++)run(100);
  const warning=severity=>run(100,{signals:[{id:'mint_authority',severity}]});
  const first=warning('warning');warning('warning');const last=warning('critical');
  const quiet=poll(cursor,opts);
  assert.equal(quiet.hasMore,true);
  assert.deepEqual(quiet.events,[]);
  assert.deepEqual(poll(quiet.cursor,opts).events.map(e=>e.eventId),[first,last]);
});

test('Meteora and buyer changes require positive evidence on the same position, bins or wallet',()=>{
  const obs=(summary,second=1)=>({finishedAt:new Date(second*1000).toISOString(),result:{data:{subject:{wallet:'owner'},summary}}});
  const p={position:'new',pool:'pool',owner:'owner',openedAt:new Date(2000).toISOString(),fundedAt:new Date(3000).toISOString()};
  const position=old=>changes('meteora.position_opened',obs({positions:old}),obs({positions:[p]},4));
  assert.equal(position([p]),null);
  assert.equal(position([]).positions[0].position,'new');
  p.owner='elsewhere';
  assert.equal(position([]),null);
  const bins={lowerBin:-1,upperBin:3};
  const range=other=>changes('meteora.out_of_range',obs({...bins,inRange:true}),obs({...other,inRange:false}));
  assert.deepEqual(range(bins),bins);
  assert.equal(range({...bins,upperBin:4}),null);
  const o={walletAddress:'buyer',boughtRaw:'1000',soldRaw:'0',remainingRaw:'1000',balanceSlot:10};
  const exit=change=>changes('trench.buyer_exit',obs({owners:[o]}),obs({owners:[{...o,remainingRaw:'0',...change}]}));
  assert.equal(exit({balanceSlot:11}),null);
  assert.equal(exit({soldRaw:'1000'}),null);
  assert.deepEqual(exit({soldRaw:'1000',balanceSlot:11}).wallets,['buyer']);
});
