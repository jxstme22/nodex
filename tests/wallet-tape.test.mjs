import assert from 'node:assert/strict';
import test from 'node:test';
import { createSandbox } from '../src/sandbox.mjs';
import { createHash } from 'node:crypto';
import { JITO_TIP_ACCOUNTS, PROGRAMS, WSOL, decodeBase58 } from '../src/solana-programs.mjs';
import { encodeBase58 } from '../src/solana-client.mjs';
import { USDC } from '../src/playbooks/sources.mjs';
import { AppError } from '../src/errors.mjs';
import { WALLET_TAPE_PLAYBOOKS } from '../src/playbooks/wallet-tape.mjs';
import { walletTapeSandbox } from '../src/playbooks/wallet-tape-sandbox.mjs';
import { walletMovement } from '../src/playbooks/wallet-tape-balances.mjs';

const [still,replay,keep] = WALLET_TAPE_PLAYBOOKS;
const input = replay.examples[0];
const owner = input.walletAddress;
const tokenAddress = input.tokenAddress;
const clientFor = () => walletTapeSandbox(createSandbox().clientForRun());
async function fixture() {
  const client = clientFor();
  const {data:list} = await client.solana.getSignaturesForAddress(owner,{limit:8});
  const signatures = list.reverse().map((row) => row.signature);
  const {data:tx} = await client.solana.getTransaction(signatures[0]);
  return { client, signatures, tx, inspect:(tx) => walletMovement(tx,{ signature:signatures[0],owner,tokenAddress,decimals:5 }) };
}
function countCalls(base) {
  let count = 0;
  const wrap = (o) => new Proxy(o,{get(target,key) {
    const v=target[key];
    if (typeof v==='function') return (...args) => { count++; return v.apply(target,args); };
    return v;
  }});
  return { getCount:() => count,client:wrap({...base,solana:wrap(base.solana),jupiter:wrap(base.jupiter)}) };
}

test('wallet Playbooks produce signed-result compatible data, exact unit strings and bounded calls',async () => {
  for (const def of WALLET_TAPE_PLAYBOOKS) {
    const {client,getCount} = countCalls(clientFor());
    const {data} = await def.prepare({...def.examples[0],format:'full'})(client);
    assert.equal(data.status,'complete',JSON.stringify(data.coverage));
    assert.ok(data.checks.some((c) => c.agree===true));
    assert.equal(data.summary.sample.checked,6);
    assert.ok(data.summary.highlights.length>=3);
    assert.ok(getCount()<=def.maxProviderCalls);
    assert.equal(getCount(),data.coverage.length);
    const [record] = data.summary.owners;
    assert.equal(record.boughtRaw,'300000000000');
    assert.equal(record.soldRaw,record.boughtRaw);
    assert.equal(record.remainingRaw,'0');
    assert.equal(data.details.movements.at(-1).walletAddress,owner);
    assert.doesNotThrow(()=>JSON.stringify(data));
  }
});

test('Replay My Trade includes fee-only failed attempts and preserves exact cash flow without assigning profit',async()=>{
  const {client,signatures} = await fixture();
  const {data:{summary}} = await replay.prepare({...input,signatures:signatures.reverse()})(client);
  assert.deepEqual(summary.trades.map((r)=>r.kind),['buy','sell','buy','failed','sell','sell']);
  assert.equal(summary.accounting.walletChangeLamports,'-30000');
  assert.equal(summary.accounting.networkFeesLamports,'30000');
  assert.equal(summary.accounting.failedFeeLamports,'5000');
  assert.equal(summary.accounting.stableChanges[0].changeRaw,'0');
  assert.equal(summary.accounting.realizedProfit,null);
  assert.equal(summary.currentExit,null);
  assert.ok(!JSON.stringify(summary).includes('accountKeys'));
});

test('Wallet replay accepts explicit signatures only within the bound and rejects lookalike addresses', async()=>{
  const {signatures}=await fixture();
  for (const patch of [{signatures:[]},{signatures:['1'.repeat(65)]},{signatures:[signatures[0],signatures[0]]},
    {signatures,limit:2},{limit:0},{limit:9},{observedAt:'2026-02-30T00:00:00Z'},{observedAt:'2026-01-01'},
    {walletAddress:'Z'.repeat(44)},{tokenAddress:WSOL},{delaySeconds:15},{foo:'unexpected'}]) {
    assert.throws(()=>replay.prepare({...input,...patch}),{ code:'INVALID_ARGUMENT' });
  }
  assert.throws(()=>keep.prepare({mode:'lp',tokenAddress}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>keep.prepare({walletAddress:owner}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>keep.prepare({tokenAddress,delaySeconds:3601}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>keep.prepare({tokenAddress,delaySeconds:1.1}),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>still.prepare({...input,poolAddress:owner}),{code:'INVALID_ARGUMENT'});
});

test('Opposite legs never override an owner balance. Multisplit accounts, loaded keys and transfer-only activity',async()=>{
  const {tx,inspect}=await fixture();
  const {meta}=tx;
  const account = structuredClone(meta.postTokenBalances[0]);
  account.accountIndex=6;
  const owner2 = structuredClone(account);
  owner2.accountIndex=7;
  owner2.owner='9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  owner2.uiTokenAmount.amount='2000000000000';
  meta.preTokenBalances.push(owner2);
  meta.postTokenBalances.push({...owner2,uiTokenAmount:{...owner2.uiTokenAmount,amount:'0'}},account);
  meta.loadedAddresses={writable:[owner2.owner,WSOL],readonly:[]};
  meta.preBalances.push(0,2039280);
  meta.postBalances.push(2039280,2039280);
  assert.equal(inspect(tx).kind,'buy');
  assert.equal(inspect(tx).tokenChangeRaw,'200000000000');
  assert.equal(inspect(tx).accountDepositLamports,'2039280');
  tx.transaction.message.instructions[0].accounts = [0,2,4,5,7];
  assert.equal(inspect(tx).kind,'inflow', 'a swap for a different account does not prove this owner traded');
  tx.transaction.message.instructions=[];
  assert.equal(inspect(tx).kind,'inflow');
  meta.postTokenBalances[0].uiTokenAmount.decimals=4;
  assert.equal(inspect(tx),null);
});

test('Wallet balances use BigInt, fee payer, decoded tip and account reserves separately',async()=>{
  const {tx,inspect} = await fixture();
  const msg=tx.transaction.message;
  const data=Buffer.alloc(12);
  data.writeUInt32LE(2);
  data.writeBigUInt64LE(12500n,4);
  msg.accountKeys.push(PROGRAMS.system,[...JITO_TIP_ACCOUNTS][0]);
  msg.instructions.push({programIdIndex:6,accounts:[0,7],data:encodeBase58(data)});
  const m=tx.meta;
  m.preBalances.push(1,1);
  m.postBalances.push(1,12501);
  m.postBalances[0]-=12500;
  m.postTokenBalances[0].uiTokenAmount.amount='18446744073709551614';
  const v=inspect(tx);
  assert.equal(v.tokenChangeRaw,'18446744073709551614');
  assert.equal(v.feeLamports,'5000');
  assert.equal(v.tipLamports,'12500');
  assert.equal(v.walletChangeLamports,'-17500');
  assert.equal(v.adjustedSol,0);
  m.preBalances[0]=2**54;
  assert.equal(inspect(tx),null);
});

test('Mint-only holder and timing samples deduplicate both reported sides of the same signature',async()=>{
  const {client}=await fixture();
  const original=client.get;
  client.get=async(path,...args)=>{
    const r=await original(path,...args);
    if (path.endsWith('/trades')) {
      const copy=structuredClone(r.data.data.at(-1));
      copy.attributes.from_token_address=tokenAddress;
      copy.attributes.to_token_address=USDC;
      r.data.data.push(copy);
    }
    return r;
  };
  for(const def of [still,keep]){
    const {data}=await def.prepare({tokenAddress})(client);
    assert.equal(data.summary.sample.checked,5);
    assert.equal(data.summary.owners[0].boughtRaw,'300000000000');
  }
});

test('Can I Keep Up? counts missed entries and partial sells without treating a later add as a full exit',async()=>{
  const {client,tx}=await fixture();
  const {data:{summary}}=await keep.prepare({...input,delaySeconds:21})(client);
  const nums=summary.delays.map(({seconds,stillOpen,closed,unknown})=>[seconds,stillOpen,closed,unknown]);
  assert.deepEqual(nums,[[15,2,0,0],[21,1,1,0],[30,1,1,0],[60,1,1,0],[120,0,2,0]]);
  const at=new Date((tx.blockTime+24)*1000).toISOString();
  const since=await keep.prepare({...input,observedAt:at})(client);
  assert.equal(since.data.summary.entries.length,1);
  assert.equal(since.data.summary.delays[0].closed,1);
  assert.equal(since.data.summary.entries[0].observedAt,at);
});

test('No transaction lookup or balance means unknown, never zero. Incomplete history cannot prove copy timing',async()=>{
  const {client,signatures}=await fixture();
  const get=client.solana.getTransaction;
  client.solana.getTransaction=async(s,...a)=>{
    if (s===signatures[1]) throw new AppError('Unavailable',{code:'SOLANA_TRANSACTION_UNAVAILABLE',status:404});
    return get(s,...a);
  };
  client.solana.getTokenAccountsByOwner=async()=>({data:{accounts:[],truncated:true}});
  const {data}=await keep.prepare(input)(client);
  assert.equal(data.status,'partial');
  assert.equal(data.summary.owners[0].remainingRaw,null);
  assert.ok(data.summary.delays.every((d)=>d.unknown===2&&d.stillOpen===0&&d.closed===0));
  assert.equal(data.summary.sample.failedReads,1);
});

test('Exact balance is used for a fresh exit quote even when wallet has multiple token accounts',async()=>{
  const {client}=await fixture();
  client.solana.getTokenAccountsByOwner=async()=>({data:{slot:478550000,accounts:['100000000000','123456789'].map((amountRaw,i)=>({
    owner,mint:tokenAddress,address:i?owner:USDC,amountRaw,decimals:5,
  })),truncated:false}});
  const {data}=await replay.prepare(input)(client);
  assert.equal(data.summary.currentExit.amountRaw,'100123456789');
  assert.equal(data.summary.currentExit.status,'quoted');
  assert.ok(data.summary.currentExit.receivedSol>0);
  client.jupiter.getQuote = async ({inputMint,outputMint,amount}) => ({data:{
    inputMint,outputMint,inAmount:amount,swapMode:'ExactIn',outAmount:'2',otherAmountThreshold:'3',
  }});
  const bad = await replay.prepare(input)(client);
  assert.equal(bad.data.summary.currentExit.status,'unknown');
  assert.equal(bad.data.summary.currentExit.receivedSol,null);
});

test('explicit signatures bound trader delay checks and gaps stay unknown', async () => {
  const { client, signatures } = await fixture();
  const [buy, sell, second, failed, partial, close] = signatures;
  const run = list => keep.prepare({ ...input, signatures: list })(client);
  const { data } = await run([sell, buy]);
  assert.equal(data.summary.sample.indexedInterval, true);
  assert.ok(data.coverage.length <= keep.maxProviderCalls);
  assert.equal(data.summary.delays.find(x => x.seconds === 15).stillOpen, 1);
  assert.equal(data.summary.delays.find(x => x.seconds === 30).closed, 1);
  for (const list of [[buy], [buy, close], [second, failed, close]]) {
    const gap = await run(list);
    assert.equal(gap.data.summary.sample.indexedInterval, false);
    assert.equal(gap.data.status, 'partial');
    assert.ok(gap.data.summary.delays.every(x => x.unknown === 1));
  }
  const valid = await run([second, partial, close]);
  assert.equal(valid.data.summary.sample.indexedInterval, true, 'a failed swap does not change the token quantity');
  assert.equal(valid.data.summary.delays.find(x => x.seconds === 120).closed, 1);
  client.solana.getSignaturesForAddress = async () => ({ data: [] });
  assert.ok((await run([buy, sell])).data.summary.delays.every(x => x.unknown === 1));
  assert.throws(() => keep.prepare({ tokenAddress, signatures }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => keep.prepare({ mode: 'lp', walletAddress: owner, signatures }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => keep.prepare({ ...input, positionAddress: owner }), { code: 'INVALID_ARGUMENT' });
});

test('LP mode follows the original position across a range reset, with ambiguity retained on incomplete samples',async()=>{
  const {lpHistorySandbox}=await import('../src/playbooks/lp-history-sandbox.mjs');
  const {LP_HISTORY_EXAMPLES}=await import('../src/playbooks/lp-history.mjs');
  const client=lpHistorySandbox(clientFor());
  const args={walletAddress:LP_HISTORY_EXAMPLES['pb.solana.lp_session'].wallet,mode:'lp',delaySeconds:130};
  const {data}=await keep.prepare(args)(client);
  assert.ok(data.coverage.length<=keep.maxProviderCalls);
  assert.equal(data.summary.entries.length,2);
  const checkpoint=data.summary.delays.find(x=>x.seconds===130);
  assert.equal(checkpoint.closed,1);
  assert.equal(checkpoint.stillOpen,1);
  assert.equal(checkpoint.unknown,0);
  const positionAddress = data.summary.entries[0].position;
  const focused = await keep.prepare({ ...args, positionAddress })(client);
  assert.deepEqual(focused.data.summary.entries.map(e => e.position), [positionAddress]);
  assert.ok(focused.data.coverage.length <= keep.maxProviderCalls);
  const tail=await keep.prepare({...args,limit:1})(client);
  assert.notEqual(tail.data.status,'complete');
  assert.ok(tail.data.summary.delays.every(x=>x.stillOpen===0));
});

test('an LP can fund through rebalance, but unreconciled vaults cannot establish timing', async () => {
  const { lpHistorySandbox } = await import('../src/playbooks/lp-history-sandbox.mjs');
  const { LP_HISTORY_EXAMPLES } = await import('../src/playbooks/lp-history.mjs');
  const client = lpHistorySandbox(clientFor());
  const walletAddress = LP_HISTORY_EXAMPLES['pb.solana.lp_session'].wallet;
  const get = client.solana.getTransaction;
  let corrupt = false;
  client.solana.getTransaction = async (...params) => {
    const response = await get(...params);
    const { innerInstructions, postTokenBalances } = response.data.meta;
    if (innerInstructions.length !== 2) return response;
    const raw = Buffer.alloc(196);
    Buffer.from(decodeBase58(innerInstructions[0].instructions[0].data)).copy(raw);
    createHash('sha256').update('event:Rebalancing').digest().copy(raw, 8, 0, 8);
    const ix = innerInstructions[1].instructions[0];
    const deposit = Buffer.from(decodeBase58(ix.data));
    deposit.copy(raw, 112, 128, 132);
    deposit.copy(raw, 124, 112, 120);
    deposit.copy(raw, 140, 120, 128);
    ix.data = encodeBase58(raw);
    if (corrupt) postTokenBalances[0].uiTokenAmount.amount = '1';
    return response;
  };
  const run = keep.prepare({ walletAddress, mode: 'lp', delaySeconds: 30 });
  const { data } = await run(client);
  assert.equal(data.summary.delays.find(x => x.seconds === 30).stillOpen, 2);
  assert.ok(data.summary.entries.every(e => e.fundedAt && e.observedAt === e.fundedAt));
  corrupt = true;
  const broken = await run(client);
  assert.ok(broken.data.summary.delays.every(x => x.unknown === 2));
});

test('CoinGecko token identity and Solana decimals stay cross-checked when Jupiter is offline',async()=>{
  const client=clientFor();
  client.jupiter=undefined;
  const {data}=await replay.prepare(input)(client);
  assert.equal(data.status,'partial');
  assert.equal(data.checks[0].agree,true);
  assert.equal(data.checks[0].values.solana,5);
  assert.equal(data.checks[0].values.coingecko,5);
  const original=client.get;
  client.get=async(...args)=>{
    const r=await original(...args);
    r.data.data.attributes.address=owner;
    return r;
  };
  const bad=await replay.prepare(input)(client);
  assert.equal(bad.data.checks[0].agree,null);
  assert.equal(bad.data.status,'partial');
  assert.ok(bad.data.signals.some(x=>x.id==='reference_check'&&x.severity==='unknown'));
});

test('Current balance older than finalized transactions is never accepted as an exit',async()=>{
  const client=clientFor();
  client.solana.getTokenAccountsByOwner=async()=>({data:{slot:1,accounts:[],truncated:false}});
  const {data}=await still.prepare(input)(client);
  assert.equal(data.status,'partial');
  assert.equal(data.summary.owners[0].remainingRaw,null);
  assert.ok(!data.signals.some(x=>x.id==='sold_and_flat'));
});

test('Limited history with no mint references does not fabricate a cash flow',async()=>{
  const client=clientFor();
  const {data}=await replay.prepare({...input,tokenAddress:USDC,walletAddress:'9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'})(client);
  assert.equal(data.status,'no_data');
  assert.equal(data.summary.trades.length,0);
  assert.equal(data.summary.accounting,null);
});

test('wallet archive gaps distinguish a partial scan from a clean miss and a total outage', async () => {
  const {client,signatures} = await fixture();
  const read = client.solana.getTransaction;
  const missing = new Set();
  const requested = [];
  const outage = () => new AppError('Unreachable archive',{ code:'SOLANA_RPC_RATE_LIMITED',status:429 });
  client.solana.getTransaction = async (signature,...args) => {
    requested.push(signature);
    if (missing.has(signature)) throw outage();
    const r = await read(signature,...args);
    // Successful references were for another mint.
    r.data.meta.err = null;
    r.data.meta.preTokenBalances = [];
    r.data.meta.postTokenBalances = [];
    return r;
  };
  for (const def of [keep,replay]) {
    const run = def.prepare(input);
    missing.clear();
    assert.equal((await run(client)).data.status,'no_data');
    requested.length = 0;
    missing.add(signatures[2]);
    missing.add(signatures[3]);
    const {data} = await run(client);
    assert.equal(data.status,'partial');
    assert.equal(data.summary.sample.failedReads,2);
    assert.equal(data.summary.sample.unmatched,4);
    assert.equal(data.summary.sample.matched,0);
    assert.equal(data.riskLevel,'unknown');
    assert.equal(requested.length,signatures.length);
    assert.equal(new Set(requested).size,signatures.length);
    assert.equal(data.coverage.filter(c=>c.error==='SOLANA_RPC_RATE_LIMITED').length,2);
    if (def===keep) assert.deepEqual(data.summary.entries,[]);
    else assert.equal(data.summary.accounting,null);
    requested.length = 0;
    signatures.forEach(s=>missing.add(s));
    assert.equal((await run(client)).data.status,'failed');
    assert.equal(requested.length,3,'halt after an entire batch fails');
  }
  client.solana.getSignaturesForAddress = async () => { throw outage(); };
  assert.equal((await keep.prepare(input)(client)).data.status,'failed');
});
