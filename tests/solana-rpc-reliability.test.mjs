import test from 'node:test';
import assert from 'node:assert/strict';
import { solanaConfig } from '../src/config.mjs';
import { SolanaClient } from '../src/solana-client.mjs';
import { createGateway } from '../src/gateway.mjs';
import { AppError } from '../src/errors.mjs';
import { ProviderLane } from '../src/provider-lane.mjs';

const upstream = 'https://mainnet.helius-rpc.com/?api-key=private-credential';
const fallback = 'https://api.mainnet-beta.solana.com/';
const success = ({ body }) => Response.json({ jsonrpc:'2.0', id:JSON.parse(body).id, result:42 });
const limited = (seconds = '2') => new Response(null, {status:429, headers:{'retry-after':seconds}});
function metered(fetchImpl, { enabled=true, limit=20, errorCode='RUN_CALL_LIMIT_EXCEEDED', ...options } = {}) {
  const attempts=[];
  const client={ solana:new SolanaClient({ rpcUrl:upstream, publicFallback:true, fetchImpl, ...options }) };
  const store={
    reserveCall(row) {
      if (attempts.length >= limit) throw new AppError('limit', {code:errorCode, status:429});
      attempts.push(row);
      return row;
    },
    finishCall(row, {status}) { row.status=status; },
  };
  const access={solana:{configured:true,enabled,name:'Solana'}};
  const gateway=createGateway({store,client,access});
  return {attempts, scoped:run=>gateway.clientForRun('key',run).solana};
}

test('Helius key requires explicit opt-in and cannot change an unrelated custom or disabled endpoint', () => {
  const env={ HELIUS_API_KEY:'private-credential' };
  assert.equal(solanaConfig(env).solanaRpcUrl,'');
  assert.equal(solanaConfig({...env,SOLANA_RPC_URL:'https://custom.invalid'}).solanaRpcUrl,'https://custom.invalid');
  assert.throws(()=>solanaConfig({SOLANA_RPC_URL:'helius'}),/HELIUS_API_KEY/);
  assert.throws(()=>solanaConfig({...env,SOLANA_RPC_URL:'https://devnet.invalid',SOLANA_RPC_PUBLIC_FALLBACK:'true'}));
  assert.throws(()=>new SolanaClient({rpcUrl:'https://devnet.invalid',publicFallback:true}));
  const configured=solanaConfig({...env,SOLANA_RPC_URL:'helius'});
  assert.equal(configured.solanaRpcUrl,upstream);
  assert.equal(configured.solanaPublicFallback,false);
});

test('a Helius 429 routes the read to public RPC only after reserving a second attempt, with no credential in results', async () => {
  const urls=[];
  const {scoped,attempts}=metered(async (url,opts)=>{
    urls.push(url);
    assert.equal(opts.redirect,'error');
    return url===upstream?limited():success(opts);
  });
  const first=await scoped('A').getSlot({toolId:'slot'});
  assert.equal(first.data.slot,42);
  assert.doesNotMatch(JSON.stringify(first),/private-credential|helius-rpc/);
  await scoped('B').getSlot({toolId:'slot2'});
  assert.deepEqual(urls,[upstream,fallback,fallback]);
  assert.deepEqual(attempts.map(r=>[r.runId,r.operation,r.status]), [
    ['A','slot','failed'],['A','slot','success'],['B','slot2','success'],
  ]);
});

test('monthly limits, quote ceilings and managed access all prevent extra dispatches', async () => {
  for (const errorCode of ['GATEWAY_QUOTA_EXCEEDED','RUN_CALL_LIMIT_EXCEEDED']) {
    let calls=0;
    const {scoped,attempts}=metered(async ()=>{calls++; return limited();},{limit:1,errorCode});
    await assert.rejects(scoped('run').getSlot(),{code:errorCode==='GATEWAY_QUOTA_EXCEEDED'?errorCode:'SOLANA_RPC_RATE_LIMITED'});
    assert.equal(calls,1);
    assert.equal(attempts[0].status,'failed');
  }
  const {scoped,attempts}=metered(async ()=>assert.fail(),{enabled:false});
  await assert.rejects(scoped('run').getSlot(),{code:'MANAGED_PROVIDER_DISABLED'});
  assert.deepEqual(attempts,[]);
});

test('no retry or endpoint change for simulation, malformed data, permission errors or invalid RPC params', async () => {
  const failures=[
    [()=>limited(),'SOLANA_RPC_RATE_LIMITED',true],
    [()=>new Response(null,{status:403}),'SOLANA_RPC_REQUEST_FAILED'],
    [()=>new Response('not JSON'),'SOLANA_RPC_INVALID_RESPONSE'],
    [()=>Response.json({jsonrpc:'2.0',id:'wrong',result:42}),'SOLANA_RPC_INVALID_RESPONSE'],
    [id=>Response.json({jsonrpc:'2.0',id,error:{code:-32602,message:upstream}}),'SOLANA_RPC_REQUEST_FAILED'],
  ];
  for (const [response,code,simulation] of failures) {
    const urls=[];
    const {scoped}=metered(async(url,opts)=>{urls.push(url);return response(JSON.parse(opts.body).id);});
    const client=scoped('test');
    await assert.rejects(simulation?client.simulateTransaction('AQID'):client.getSlot(),error=>{
      assert.equal(error.code,code);
      assert.doesNotMatch(JSON.stringify(error)+error.message,/private-credential/);
      return true;
    });
    assert.deepEqual(urls,[upstream]);
  }
});

test('transient network, unhealthy node, timeout and 5xx responses receive one bounded fallback',async()=>{
  for (const failure of [
    ()=>{throw new Error(upstream);},
    ()=>{throw new DOMException(upstream,'TimeoutError');},
    id=>Response.json({jsonrpc:'2.0',id,error:{code:-32005,message:upstream}}),
    id=>Response.json({jsonrpc:'2.0',id,error:{code:-32429,message:upstream}}),
    ()=>new Response(null,{status:503}),
  ]) {
    const {scoped,attempts}=metered(async (url,opts)=>url===upstream?failure(JSON.parse(opts.body).id):success(opts));
    assert.equal((await scoped('test').getSlot()).data.slot,42);
    assert.equal(attempts.length,2);
  }
  const {scoped,attempts}=metered(async()=>{throw new Error(upstream);});
  await assert.rejects(scoped('run').getSlot(),error=>error.code==='SOLANA_RPC_NETWORK_ERROR'&&!JSON.stringify(error).includes('private-credential'));
  assert.equal(attempts.length,2);
});

test('long Retry-After and queue timeout never debit a workspace for a non-dispatched request', async()=>{
  const {scoped,attempts}=metered(async()=>limited('60'),{publicFallback:false,timeoutMs:300});
  for(const id of ['A','B']) await assert.rejects(scoped(id).getSlot(), {code:'SOLANA_RPC_RATE_LIMITED'});
  assert.equal(attempts.length,1);
  assert.equal(attempts[0].runId,'A');
});

test('simultaneous wallet runs share one paced lane and keep separate metering',async()=>{
  const times=[];
  const {scoped,attempts}=metered(async(_url,opts)=>{times.push(performance.now());return success(opts);});
  const ids=['trader','lp','replay','trader'];
  await Promise.all(ids.map(id=>scoped(id).getSlot()));
  assert.deepEqual(attempts.map(a=>a.runId),ids);
  assert.ok(times.at(-1)-times[0]>=350);
});

test('a long cooldown reroutes already queued reads without reserving an unused attempt',async()=>{
  const urls=[];
  const {scoped,attempts}=metered(async(url,opts)=>{
    urls.push(url);
    return url===upstream ? limited('60') : success(opts);
  });
  const results=await Promise.all(['A','B'].map(id=>scoped(id).getSlot()));
  assert.ok(results.every(x=>x.data.slot===42));
  assert.deepEqual(urls,[upstream,fallback,fallback]);
  assert.equal(attempts.length,3);
  assert.equal(attempts.filter(a=>a.status==='failed').length,1);
});

test('a retry with a short deadline expires behind a longer queued job before capacity opens', async () => {
  const lane = new ProviderLane({spacing:0,name:'Fixture',code:'BUSY'});
  const release = Promise.withResolvers();
  const long = performance.now()+2000;
  const workers = Array.from({length:4}, () => lane.dispatch(long, () => release.promise));
  const waiting = lane.dispatch(long, () => 42);
  const expiring = lane.dispatch(performance.now()+25, () => assert.fail('expired job dispatched'));
  const cutoff = setTimeout(() => release.resolve(), 500);
  try {
    await assert.rejects(expiring, {code:'BUSY'});
  } finally {
    clearTimeout(cutoff);
    release.resolve();
    await Promise.all(workers);
  }
  assert.equal(await waiting,42);
});
