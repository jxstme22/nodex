import test from 'node:test';
import assert from 'node:assert/strict';
import { scoutPools, inspectPool, defaults, ids, classify, compareSize, recorded, investigate, liveRunner } from '../src/web/investigation-agent.js';
import { sample } from '../src/web/investigation-sample.js';

test('recorded investigation stops at two mints and one activity check, and reprices both sizes',async()=>{
  let calls=0;
  const run = (...args)=>{ calls++; return recorded(sample)(...args); };
  const {discovery,rows,qualified} = await investigate({},run);
  assert.equal(discovery.summary.scannedPoolCount,20);
  assert.deepEqual(rows.map(r=>r.decision),['Excluded','Review','Skipped']);
  assert.equal(calls,6);
  assert.equal(qualified,0);
  assert.equal(rows[0].activity.status,'partial');
  assert.equal(rows[0].exit.summary.exit.receivedUsd,953.67);
  const {full,tenth} = await compareSize(rows[0],run);
  assert.deepEqual([full,tenth].map(d=>d.summary.exit.receivedUsd),[953.1,98.52]);
  assert.equal(calls,8);
  assert.equal(classify(discovery,tenth,rows[0].safety,rows[0].tokenAddress),'Excluded');
  assert.equal(sample.follow.subject.tokenAddress,rows[1].tokenAddress);
  assert.ok(Date.parse(sample.follow.generatedAt)>Date.parse(rows[1].safety.generatedAt));
  assert.deepEqual(sample.follow.signals.map(s=>s.id),rows[1].safety.signals.filter(s=>s.severity==='warning').map(s=>s.id));
  assert.equal(sample.follow.signals.find(s=>s.id==='new_market').value,19.93);
  assert.doesNotMatch(JSON.stringify(sample), /cnk_|attestation|runId|keyId|accountId/);
});

test('empty, incomplete, duplicate, no-route and unavailable cases remain distinct', async()=>{
  const empty=await investigate(defaults,async()=>({status:'no_data',summary:{shortlist:[]}}));
  assert.equal(empty.incomplete,false);
  assert.equal(empty.investigated,0);
  await assert.rejects(investigate(defaults,async()=>({status:'failed'})),/unavailable/);
  const d=structuredClone(sample.scout);
  d.summary.shortlist[1]=d.summary.shortlist[0];
  const result=await investigate(defaults,async(id,args)=>{
    if(id===ids.discover)return d;
    if(id===ids.exit)throw Error('Quote expired');
    return {...sample['safety-NBR'],signals:[]};
  });
  assert.equal(result.incomplete,true);
  assert.equal(result.investigated,1);
  assert.equal(result.rows[1].reason,'Duplicate mint');
  assert.equal(result.rows[0].decision,'Incomplete');
  assert.match(result.rows[0].missing[0],/expired/);
  const unavailable={status:'partial',signals:[{id:'exit_route',severity:'critical'}],summary:{exit:{receivedUsd:null}}};
  assert.equal(classify(d,unavailable,null),'Excluded');
});

test('research requires fresh, complete, agreeing checks with both size gates clear',()=>{
  const exit=structuredClone(sample.NBR);
  exit.summary.lastTradeAt=exit.generatedAt;
  const safety={...sample['safety-NBR'],signals:[],riskLevel:'low',checks:sample['safety-NBR'].checks.filter(c=>c.agree)};
  const decide=()=>classify(sample.scout,exit,safety,safety.subject.tokenAddress);
  assert.equal(decide(),'Research');
  for (const [key,value] of [['costBps',300],['sizeSlippageBps',200],['costBps',null]]) {
    const original=exit.summary.exit[key];
    exit.summary.exit[key]=value;
    assert.equal(decide(),'Review');
    exit.summary.exit[key]=original;
  }
  for(const value of [null,'invalid','2020-01-01','2099-01-01']){
    exit.summary.lastTradeAt=value;
    assert.equal(decide(),'Review');
  }
  exit.summary.lastTradeAt=exit.generatedAt;
  safety.checks[0].agree=false;
  assert.equal(decide(),'Review');
});

test('zero-cap live runner checks identity, receipt, mode and freshness',async()=>{
  let valid=true, mode, mint=sample.NBR.subject.tokenAddress, generatedAt=new Date().toISOString();
  const run=liveRunner(async (path,input)=>{
    if(path.endsWith('/verify'))return {valid:true,resultMatches:valid};
    assert.equal(input.maxCostMicros,0);
    return {run:{mode,attestation:{},status:'complete',result:{data:{...sample.NBR,generatedAt,subject:{tokenAddress:mint}}}}};
  });
  const execute=()=>run(ids.exit,{tokenAddress:sample.NBR.subject.tokenAddress});
  await execute();
  valid=false;await assert.rejects(execute(),/verification/);
  valid=true;generatedAt='2020-01-01';await assert.rejects(execute(),/too old/);
  mint='other';await assert.rejects(execute(),/inputs/);
  mode='test';await assert.rejects(execute(),/simulated/);
});

test('pool discovery runs one screen, inspects only the chosen pool and separates unavailable evidence', async()=>{
  const calls=[];
  const input={maxAgeHours:6,minLiquidityUsd:10000,minVolume24hUsd:0,focus:'newest',dexId:'raydium'};
  const pool={poolAddress:'pool',baseToken:{address:'base'}};
  const run=async(id,args)=>{
    calls.push([id,args]);
    if(id===ids.discover) return {status:'partial',summary:{shortlist:[pool]}};
    if(id===ids.activity) return {summary:{pool:{baseTokenAddress:'base'}}};
    if(id===ids.exit) throw Error('missing receipt');
    return {summary:{authorities:{mint:'active'}}};
  };
  const scan=await scoutPools(input,run);
  assert.deepEqual(calls,[[ids.discover,{...input,limit:5}]]);
  await assert.rejects(inspectPool(scan,'other',1000,run),/known token/);
  await assert.rejects(inspectPool(scan,'pool',0,run),/size/);
  const row=await inspectPool(scan,'pool',1000,run);
  assert.equal(row.exit,null);
  assert.equal(row.safety.summary.authorities.mint,'active');
  assert.deepEqual(calls.slice(1),[[ids.safety,{tokenAddress:'base'}],[ids.activity,{poolAddress:'pool',lookbackHours:1}],
    [ids.exit,{tokenAddress:'base',exitTo:'USDC',sizeUsd:1000}]]);
  await assert.rejects(inspectPool(scan,'pool',1000,async()=>({summary:{pool:{baseTokenAddress:'other'}}})),/disagree/);
  pool.createdAt=new Date().toISOString();
  calls.length=0;
  const fresh=await inspectPool(scan,'pool',1000,run);
  assert.equal(fresh.activity,undefined);
  assert.deepEqual(calls.map(([id])=>id),[ids.safety,ids.exit]);
  await assert.rejects(scoutPools(input,async()=>({status:'failed'})),/unavailable/);
});
