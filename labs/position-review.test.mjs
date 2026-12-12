import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { compareExits, reviewWallet } from './position-review.mjs';
import { USDC } from '../src/playbooks/sources.mjs';

const pair = () => JSON.parse(readFileSync(new URL('./jup-replay.json',import.meta.url),'utf8'));

test('recorded JUP pair separates proceeds and mark changes without inferring causation',()=>{
  const result = compareExits(...pair());
  assert.deepEqual([result.listedChangeUsd,result.proceedsChangeUsd,result.gapChangeBps],[0.84,0.58,1.4]);
  assert.equal(result.routeLabelsChanged,true);
  assert.equal(result.status,'compared');
  assert.deepEqual(result.crossings,[]);
  assert.deepEqual(result.receipts,[]);
});

test('only new crossings trigger and existing warnings remain visible',()=>{
  const [first,last]=pair();
  last.summary.exit.costBps=300;
  last.summary.exit.sizeSlippageBps=200;
  last.signals.push({id:'exit_cost',severity:'warning'});
  const result=compareExits(first,last);
  assert.equal(result.status,'review');
  assert.deepEqual(result.crossings.map(c=>c.threshold),[300,200]);
  const repeat=compareExits(last,{...last,generatedAt:'2026-12-12T03:00:00Z'});
  assert.deepEqual(repeat.crossings,[]);
  assert.deepEqual(repeat.flags,['exit_cost']);
});

test('no comparison when the question, method or source changed or a receipt was reused',()=>{
  for (const mutate of [
    r=>r.subject.amount++, r=>r.subject.tokenAddress='different',r=>r.subject.exitTo='SOL',
    r=>r.playbook.revision++, r=>r.checks[0].values.jupiter=null,
    r=>r.generatedAt='invalid',r=>r.runId='initial',
    r=>{delete r.subject.amount; r.subject.sizeUsd=1000},
  ]) {
    const [first,last]=pair();
    first.runId='initial';
    mutate(last);
    const result=compareExits(first,last);
    assert.equal(result.status,'review');
    assert.equal(result.gapChangeBps,undefined);
  }
});

test('outage, price conflict and explicit route loss have distinct reasons',()=>{
  const [first,last]=pair();
  last.checks[0].agree=false;
  assert.equal(compareExits(first,last).reason,'unconfirmed_price');
  last.status='partial';
  last.summary.exit.receivedUsd=null;
  assert.equal(compareExits(first,last).reason,'incomplete_quote');
  last.signals.find(s=>s.id==='exit_route').severity='critical';
  assert.equal(compareExits(first,last).reason,'no_route_reported');
});

function fixture() {
  const holdings=['a','b','b','c','d',USDC].map((mint,i)=>({mint,amount:10,valueUsd:[300,202,201,100,250,900][i]}));
  return {
    playbook:{id:'pb.solana.wallet_health'}, subject:{network:'solana',walletAddress:'example'},
    status:'complete', signals:[{id:'approval',severity:'warning'}],
    summary:{holdings,unpricedCount:1,truncated:false,tokenAccounts:{withBalance:7}},
    checks:['a','b','c','d'].map(subject=>({subject,field:'decimals',agree:true})),
  };
}

test('wallet sample groups mints, caps quotes, skips USDC and shows failed coverage',async()=>{
  const calls=[];
  const result=await reviewWallet('example',async(id,args)=>{
    if (id==='pb.solana.wallet_health') return fixture();
    assert.equal(id,'pb.solana.exit_check');
    calls.push([args.tokenAddress,args.amount]);
    if (args.tokenAddress==='a') throw Error('provider unavailable');
    const [quote]=pair();
    quote.subject={...quote.subject,...args};
    return quote;
  });
  assert.deepEqual(calls,[['b',20],['a',10],['d',10]]);
  assert.equal(result.unpricedAccounts,1);
  assert.equal(result.otherPricedMints,1);
  assert.equal(result.consideredWalletMarksUsd,953);
  assert.equal(result.quotedWalletMarksUsd,653);
  assert.deepEqual(result.walletFlags,['approval']);
  assert.equal(result.rows[1].reason,'quote_unavailable');
  assert.equal(result.rows[1].proceedsUsd,undefined);
});

test('reject incomplete wallet snapshots before requesting quotes',async()=>{
  for (const mutate of [r=>r.summary.truncated=true,r=>r.summary.holdings.pop(),r=>r.status='partial',r=>r.subject.walletAddress='other']) {
    const wallet=fixture();
    mutate(wallet);
    let calls=0;
    const result=await reviewWallet('example',async()=>{calls++;return wallet});
    assert.equal(result.reason,'incomplete_holdings');
    assert.equal(calls,1);
  }
});

test('unconfirmed token units and mismatched responses do not count as quotes',async()=>{
  const wallet=fixture();
  wallet.checks[0].agree=false;
  const result=await reviewWallet('example',async id=>id.endsWith('wallet_health')?wallet:pair()[0]);
  assert.equal(result.quotedWalletMarksUsd,0);
  assert.deepEqual(result.rows.map(r=>r.reason),['mismatched_quote','unconfirmed_units','mismatched_quote']);
});
