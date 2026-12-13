import { AppError } from '../errors.mjs';
import { WSOL } from '../solana-programs.mjs';
import { compareNumbers, compareValues, ensureKeys, FORMAT_SCHEMA, invalid, number, playbookResult, readFormat, signal } from './contract.mjs';
import { attempt, readAccounts, readJupiterPrices, readMint, readQuote, readTokenAccounts, skipped, USDC, USDT } from './sources.mjs';
import { CG, decodePool, readList, readPools, rows } from './trench-market.mjs';
import { decodePumpCurve, pumpCurveAddress } from './trench-pump.mjs';
import { units, validKey, validSignature, walletMovement } from './wallet-tape-balances.mjs';

const STILL = 'pb.solana.still_in';
const REPLAY = 'pb.solana.replay_trade';
const KEEP = 'pb.solana.keep_up';
const LIMIT = 8;
const OWNER_CAP = 4;
const example = { tokenAddress:'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', walletAddress:'CRnkKQTxctQ7LHVN3yssdgJyEksBJeBrDdwZAxBtsJoZ' };
export const WALLET_TAPE_EXAMPLES = {
  [STILL]: { ...example }, [REPLAY]: { ...example }, [KEEP]: { ...example, delaySeconds: 60 },
};
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const address = { type:'string', pattern:'^[1-9A-HJ-NP-Za-km-z]{32,44}$' };
const optionalKey = (v, label) => { if (v !== undefined && !validKey(v)) throw invalid(label + ' must be a 32-byte Solana address.'); };
function validate(input, definition) {
  ensureKeys(input, Object.keys(definition.inputSchema.properties));
  const { tokenAddress, walletAddress, poolAddress, limit = LIMIT, mode = 'trader', signatures, observedAt, delaySeconds = 60 } = input;
  optionalKey(tokenAddress, 'tokenAddress');
  optionalKey(walletAddress, 'walletAddress');
  optionalKey(poolAddress, 'poolAddress');
  optionalKey(input.positionAddress, 'positionAddress');
  if (!['trader','lp'].includes(mode)) throw invalid('mode must be trader or lp.');
  if (mode === 'lp' && (tokenAddress || signatures)) throw invalid('Use poolAddress or positionAddress to select a DLMM position in lp mode.');
  if (mode !== 'lp' && input.positionAddress) throw invalid('Use positionAddress only in lp mode.');
  if (mode !== 'lp' && (!tokenAddress || tokenAddress === WSOL)) throw invalid('Provide tokenAddress for a token other than wrapped SOL.');
  if ((mode === 'lp' || definition.id === REPLAY || signatures) && !walletAddress) throw invalid('Provide walletAddress for this replay.');
  if (poolAddress && walletAddress && definition.id === STILL) throw invalid('Choose wallet history or a pool sample for this mint.');
  if (!integer(limit,1,LIMIT)) throw invalid('limit must be an integer from 1 to 8.');
  if (!integer(delaySeconds,1,3600)) throw invalid('delaySeconds must be an integer from 1 to 3600.');
  if (signatures !== undefined && (!Array.isArray(signatures) || !integer(signatures.length,1,limit) ||
    new Set(signatures).size !== signatures.length || !signatures.every(validSignature))) {
    throw invalid('Provide distinct finalized signatures within the transaction limit.');
  }
  if (observedAt !== undefined && (typeof observedAt !== 'string' || observedAt.length > 30 ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(observedAt) || !Number.isFinite(Date.parse(observedAt))
    || new Date(observedAt).toISOString().slice(0,19) !== observedAt.slice(0,19)
    || Date.parse(observedAt)>Date.now())) throw invalid('observedAt must be a past UTC timestamp ending in Z.');
  return { ...input, mode, limit, delaySeconds, format:readFormat(input.format) };
}

function reference(client,mint,toolId) {
  return attempt({id:'coingecko-token',provider:'coingecko'}, async () => {
    const {data,meta} = await client.get(CG+'/tokens/'+mint,{}, {toolId});
    const token = data?.data?.attributes;
    if (token?.address!==mint || !integer(token.decimals,0,255)) {
      throw new AppError('CoinGecko did not return a matching token.',{code:'COINGECKO_INVALID_RESPONSE',status:502,details:meta});
    }
    const price = number(token.price_usd);
    return {data:{decimals:token.decimals,priceUsd:price>0?price:null},meta};
  });
}

function sourceError() { return new AppError('Pool does not match this Solana mint.', { status:422, code:'POOL_MISMATCH' }); }
async function market(client, args, toolId) {
  const { tokenAddress, poolAddress } = args;
  const pools = !poolAddress ? await readPools(client, toolId, tokenAddress) :
    await attempt({ id:'markets',provider:'coingecko' }, async () => {
      const r = await client.get(CG+'/pools/'+poolAddress, {}, { toolId });
      const pool = decodePool(r.data?.data);
      if (pool?.poolAddress !== poolAddress || ![pool?.mint,pool?.quoteMint].includes(tokenAddress)) throw sourceError();
      return { data:[pool],meta:r.meta };
    });
  const pool = pools.data?.find((v) => v.mint === tokenAddress || v.quoteMint === tokenAddress);
  if (!pool) return { coverage:[pools.coverage], records:[], sampling:false };
  const result = await readList(client, toolId, 'pool-trades', CG+'/pools/'+pool.poolAddress+'/trades',
    { include_anomalous:true }, { trades:true });
  // A signature can include opposing swaps under the same reported sender.
  // Retain one candidate per transaction, then verify the net owner deltas.
  const records = new Map();
  let rejected = 0;
  for (const row of result.data ?? []) {
    const a = row?.attributes;
    if (!validSignature(a?.tx_hash) || !validKey(a.tx_from_address) || !Number.isSafeInteger(a.block_number)
      || ![pool.mint,pool.quoteMint].includes(a.from_token_address) || ![pool.mint,pool.quoteMint].includes(a.to_token_address)
      || a.from_token_address === a.to_token_address || !Number.isFinite(Date.parse(a.block_timestamp))) { rejected++; continue; }
    const entry = records.get(a.tx_hash);
    if (entry) { entry.mixed = true; continue; }
    const price = Number(a.from_token_address === tokenAddress ? a.price_from_in_usd : a.price_to_in_usd);
    records.set(a.tx_hash, { owner:a.tx_from_address, signature:a.tx_hash, slot:a.block_number,
      at:Date.parse(a.block_timestamp), price:Number.isFinite(price) && price > 0 ? price : null,
      mixed:false, anomalous:a.is_anomalous === true });
  }
  const list = [...records.values()].sort((a,b) => a.slot - b.slot);
  return { poolAddress:pool.poolAddress, coverage:[pools.coverage,result.coverage], records:list, rejected, capped:result.data?.length === 300,
    sampling: Boolean(result.data), createdAt:pool.createdAt };
}

async function rpc(client, method, params, toolId, id) {
  const identity = {provider:'solana',id};
  if (!client.solana?.[method]) return skipped(identity,'not_configured');
  return attempt(identity, () => client.solana[method](params.key,{ ...params.options,toolId }), { missingCodes:['SOLANA_TRANSACTION_UNAVAILABLE'] });
}

async function history(client, args, toolId, feed, decimals) {
  const { signatures, walletAddress, tokenAddress, limit } = args;
  const coverage = [];
  let selected, bounded = false;
  if (signatures) selected = signatures.map((signature) => ({signature,owner:walletAddress}));
  else if (walletAddress) {
    const result = await rpc(client,'getSignaturesForAddress',{key:walletAddress,options:{limit:limit+1}},toolId,'wallet-history');
    coverage.push(result.coverage);
    selected = (result.data ?? []).slice(0,limit).map((v) => ({signature:v.signature,owner:walletAddress,slot:v.slot}));
    bounded = result.data?.length > limit;
  } else {
    const all = feed.records;
    const n = Math.floor(limit/2);
    bounded = all.length > limit || feed.capped;
    selected = all.length > limit ? [...all.slice(0,n),...all.slice(-(limit-n))] : all;
    if (toolId===KEEP && all.length>limit) {
      // Keep a continuous sample for each selected sender. Mixing the
      // earliest and latest fills can hide a full exit in the middle.
      const byOwner = new Map();
      for (const row of all) {
        if (!byOwner.has(row.owner)) byOwner.set(row.owner,[]);
        byOwner.get(row.owner).push(row);
      }
      selected = [];
      const candidates = [...byOwner.values()].sort((a,b) =>
        Number(b.length>=2) - Number(a.length>=2) || a[0].at - b[0].at);
      for (const group of candidates) {
        if (group.length + selected.length <= limit) selected.push(...group);
      }
      if (!selected.length) selected=all.slice(-limit);
    }
  }
  const movements = [];
  let unmatched = 0, failedReads = 0, unavailable = 0;
  for (let i=0; i<selected.length; i+=3) {
    const chunk = await Promise.all(selected.slice(i,i+3).map(async (item,j) => {
      const r = await rpc(client,'getTransaction',{key:item.signature},toolId,'transaction-'+(i+j+1));
      return { item,r };
    }));
    for (const { item,r } of chunk) {
      coverage.push(r.coverage);
      if (!r.data) { failedReads++; continue; }
      const movement = walletMovement(r.data,{ ...item,tokenAddress,decimals });
      if (!movement) {
        unmatched++;
        if (!walletAddress || signatures || r.data.meta?.preTokenBalances?.some((x) => x?.mint === tokenAddress)
          || r.data.meta?.postTokenBalances?.some((x) => x?.mint === tokenAddress)) unavailable++;
        continue;
      }
      movements.push(movement);
    }
    if (chunk.every(({r}) => r.coverage.status === 'failed')) {
      failedReads += selected.length - i - chunk.length;
      break;
    }
  }
  movements.sort((a,b) => a.slot - b.slot);
  let indexedInterval = null;
  if (signatures && toolId===KEEP) {
    // User-selected transactions can skip an earlier exit or another buy.
    // Verify every intervening successful reference within one bounded page.
    // Never extend this clock beyond the last supplied transaction.
    indexedInterval = false;
    if (movements.length >= 2 && !failedReads && !unavailable) {
      const latest = movements.at(-1);
      const index = await rpc(client,'getSignaturesForAddress',
        {key:walletAddress,options:{limit:50,before:latest.signature}},toolId,'wallet-interval');
      coverage.push(index.coverage);
      const refs = index.data ?? [];
      const first = refs.findIndex(x => x.signature === movements[0].signature);
      const span = refs.slice(0,first+1);
      indexedInterval = first >= 0 && span.every(x => x.slot <= latest.slot && (x.err != null || signatures.includes(x.signature)))
        && movements.slice(0,-1).every(x => span.some(y => y.slot === x.slot && y.signature === x.signature));
    }
  }
  return { movements, coverage, selected:selected.length, unmatched, bounded, failedReads, unavailable, indexedInterval };
}

async function currentOwners(client, toolId, args, history, mint, creator) {
  const { tokenAddress, walletAddress } = args;
  const observed = [...new Set(history.movements.map((t) => t.walletAddress))];
  const candidates = [...new Set([walletAddress,creator,...observed].filter(Boolean))];
  const targets = candidates.slice(0,OWNER_CAP);
  const checks = await Promise.all(targets.map(async (owner,i) => {
    if (!mint?.program) return {owner,balance:null};
    const r = await readTokenAccounts(client,owner,mint.program,toolId,'balance-'+(i+1));
    const relevant = r.data?.accounts?.filter((x) => x.mint === tokenAddress);
    const latest = Math.max(0,...history.movements.filter((x) => x.walletAddress===owner).map((x) => x.slot));
    const valid = relevant && !r.data.truncated && Number.isSafeInteger(r.data.slot) && r.data.slot >= latest &&
      relevant.every((x) => x.owner === owner && x.decimals === mint.decimals) &&
      new Set(relevant.map((x) => x.address)).size === relevant.length;
    const balance = valid ? relevant.reduce((n,x) => n+BigInt(x.amountRaw),0n) : null;
    return { owner,balance,coverage:r.coverage,slot:r.data?.slot??null };
  }));
  const owners = candidates.map((owner) => {
    const current = checks.find((x) => x.owner === owner);
    const remaining = current?.balance ?? null;
    const changes = history.movements.filter((t) => t.walletAddress === owner);
    const bought = sumRaw(changes.filter((x) => x.kind === 'buy'),'tokenChangeRaw');
    const sold = -sumRaw(changes.filter((x) => x.kind === 'sell'),'tokenChangeRaw');
    const dec = mint?.decimals ?? changes.find((x) => x.decimals != null)?.decimals;
    return { walletAddress:owner, role:owner === creator ? 'creator' : owner === walletAddress ? 'followed' :
      owner === observed[0] ? 'first observed' : 'later observed', sampledTransactions:changes.length,
      boughtRaw:String(bought), soldRaw:String(sold), netRaw:String(sumRaw(changes,'tokenChangeRaw')),
      bought:units(bought,dec), sold:units(sold,dec), remainingRaw:remaining?.toString() ?? null, remaining:units(remaining,dec),
      balanceSlot:current?.slot??null,
      transfers:changes.filter((x) => ['inflow','outflow'].includes(x.kind)).length };
  });
  return { owners,coverage:checks.map((x) => x.coverage).filter(Boolean) };
}
function sumRaw(rows,key) {
  return rows.reduce((n,x) => n + BigInt(x[key] ?? 0),0n);
}


const delaysFor = (seconds) => [...new Set([15,30,60,120,seconds])].sort((a,b) => a-b);
const parsed = (v) => Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;

function delayRows(entries, seconds, now, market = []) {
  return delaysFor(seconds).map((s) => {
    const results = entries.map((e) => {
      const base = parsed(e.observedAt ?? e.openedAt);
      const time = base === null ? null : base + s*1000;
      const close = parsed(e.closedAt);
      let outcome = 'unknown';
      if (time !== null && time <= now && !e.ambiguous) {
        if (close !== null && close <= time) outcome = 'closed';
        else if (time <= e.until) outcome = 'stillOpen';
      }
      // A print gives context for market movement only. Historical Jupiter
      // quotes and order fill probabilities cannot be reconstructed here.
      const point = outcome === 'stillOpen' ? market.find((x) =>
        x.at >= time && x.at <= time+15000 && !x.mixed && !x.anomalous && x.price !== null) : null;
      return { outcome, at:time !== null ? new Date(time).toISOString() : null, printUsd:point?.price??null,
        printAt:point ? new Date(point.at).toISOString() : null };
    });
    const count = (v) => results.filter((x) => x.outcome === v).length;
    return {seconds:s,stillOpen:count('stillOpen'),closed:count('closed'),unknown:count('unknown'),results};
  });
}

function delaySummary(entries,args,market=[]) {
  const delays = delayRows(entries,args.delaySeconds,Date.now(),market);
  const classes = delays.find((r) => r.seconds === args.delaySeconds);
  const highlights = rows({ 'Entry observations':entries.length, 'Delay':args.delaySeconds+'s',
    'Still open':classes.stillOpen,'Already closed':classes.closed,'Unknown':classes.unknown });
  return { delays,entries,highlights };
}

function traderEntries(history, owners, args, feed) {
  const entries = [];
  for (const owner of owners) {
    const movements = history.movements.filter((x) => x.walletAddress === owner.walletAddress);
    const ambiguousSlots = new Set(movements.filter((x,i) => x.slot === movements[i-1]?.slot).map((x) => x.slot));
    const firstObservation = parsed(args.observedAt);
    for (const [index, buy] of movements.entries()) {
      if (buy.kind !== 'buy') continue;
      const start = parsed(buy.at);
      if (firstObservation !== null && start !== null && firstObservation < start) continue;
      let q = BigInt(buy.tokenChangeRaw);
      let until = start ?? 0, closedAt = null, uncertain = false;
      const later = movements.slice(index+1);
      // Count each buy independently. A later sale must remove the entire
      // observed inventory since that entry (including subsequent adds).
      for (const next of later) {
        const at = parsed(next.at);
        if (at === null || at < until || ambiguousSlots.has(next.slot) || ['inflow','outflow'].includes(next.kind)) {
          uncertain = true;
          break;
        }
        q += BigInt(next.tokenChangeRaw);
        until = at;
        if (q <= 0n) { closedAt = next.at; break; }
      }
      const missing = history.failedReads > 0 || history.unavailable > 0 || history.indexedInterval === false ||
        (!args.walletAddress && Boolean(feed.rejected));
      if (!args.signatures && !closedAt && !uncertain && !missing && owner.remainingRaw !== null && BigInt(owner.remainingRaw) >= q) {
        until = Date.now();
      }
      if (!args.walletAddress) until = Math.min(until,feed.records.at(-1)?.at??0);
      entries.push({ owner:owner.walletAddress, openedAt:buy.at, observedAt:args.observedAt??buy.at, signature:buy.signature,
        amountRaw:buy.tokenChangeRaw, closedAt, until, ambiguous:missing || start == null || ambiguousSlots.has(buy.slot) });
    }
  }
  return entries;
}

function delaySignal(summary, args, sources) {
  const row = summary.delays.find((d) => d.seconds === args.delaySeconds);
  return signal({id:'delay_window',severity:row.closed?'warning':row.unknown||!row.stillOpen?'unknown':'info',core:true,
    title:summary.entries.length ? 'After '+row.seconds+' seconds, '+row.stillOpen+' observed entries remained open, '+row.closed+' had closed and '+row.unknown+' could not be resolved.' : 'No matching entry could be timed.',
    value:{seconds:row.seconds,stillOpen:row.stillOpen,closed:row.closed,unknown:row.unknown},sources});
}

async function lpDelays(client,args) {
  const { LP_HISTORY_PLAYBOOKS } = await import('./lp-history.mjs');
  const def = LP_HISTORY_PLAYBOOKS.find((x) => x.id === 'pb.solana.lp_session');
  const request = {wallet:args.walletAddress,limit:args.limit,format:args.format,
    ...(args.poolAddress && {pool:args.poolAddress}),...(args.positionAddress && {position:args.positionAddress})};
  const {data} = await def.prepare(request)(client);
  const positions = data.summary.positions ?? [];
  const entries = positions.filter((x) => !args.observedAt || !x.fundedAt || parsed(x.fundedAt)<=parsed(args.observedAt)).map((p) => {
    const disruptive = (data.summary.events??[]).filter((e) => {
      if (e.position !== p.position || !['remove','rebalance','resize'].includes(e.kind) || parsed(e.at) == null) return false;
      // A newly created position can be funded with rebalance_liquidity.
      // Only exempt the unambiguous first deposit, never a simultaneous withdrawal.
      return !(e.kind === 'rebalance' && e.signature === p.fundingSignature
        && (BigInt(e.addedX) || BigInt(e.addedY))
        && [e.withdrawnX,e.withdrawnY,e.feeX,e.feeY,...e.rewardsRaw].every(n => BigInt(n) === 0n));
    }).map((e) => parsed(e.at));
    const start = parsed(p.fundedAt), end = parsed(p.closedAt);
    const until = Math.min(end ?? Date.now(),...disruptive);
    return {
      owner:p.owner,position:p.position,pool:p.pool,openedAt:p.openedAt,closedAt:p.closedAt,
      fundedAt:p.fundedAt,observedAt:args.observedAt??p.fundedAt,lowerBin:p.lowerBin,upperBin:p.upperBin,activeBinAtDeposit:p.activeBinAtDeposit,
      fundingSide:p.fundingSide,until:until-1,
      ambiguous:start==null || (end!=null && end<start) || !p.completeHistory || !p.vaultsReconciled || !p.fundingSide ||
        data.summary.eventCount > data.summary.events?.length };
  });
  const summary = {mode:'lp',...delaySummary(entries,args)};
  const timing = delaySignal(summary,args,data.coverage.map((x) => x.id));
  return {
    summary, status: data.status === 'complete' && (!entries.length || summary.delays.some((x) => x.unknown)) ? 'partial' : data.status,
    signals:[timing,...data.signals],checks:data.checks,coverage:data.coverage,
    caveats:[...data.caveats,'Delay starts with the first deposit unless an observation time was supplied. A position may be open but out of range. After a removal or rebalance the original exposure is uncertain.'],
    details:{ session:data.summary },
  };
}

function reconcile(movements) {
  if (!movements.length) return null;
  const raw = (k) => String(sumRaw(movements,k));
  const amount = (k) => units(raw(k),9);
  return {
    walletChangeLamports:raw('walletChangeLamports'),walletSol:amount('walletChangeLamports'),
    networkFeesLamports:raw('feeLamports'),networkFeesSol:amount('feeLamports'),
    failedFeeLamports:String(sumRaw(movements.filter((x) => x.kind === 'failed'),'feeLamports')),
    knownTipsLamports:raw('tipLamports'),knownTipsSol:amount('tipLamports'),
    accountDepositLamports:raw('accountDepositLamports'),accountDepositSol:amount('accountDepositLamports'),
    wrappedChangeLamports:raw('wrappedChangeLamports'),netTokenChangeRaw:raw('tokenChangeRaw'),
    stableChanges:[USDC,USDT].map((mint) => ({ mint,changeRaw:String(sumRaw(
      movements.flatMap((x) => x.stableChanges).filter((x) => x.mint === mint),'changeRaw')) })),
    realizedProfit:null,
  };
}

async function quoteBalance(client, owner, tokenAddress, toolId) {
  const amount = owner?.remainingRaw;
  if (!amount || amount === '0' || BigInt(amount) > 18446744073709551615n) return null;
  const result = await readQuote(client,{inputMint:tokenAddress,outputMint:WSOL,amount},toolId,'current-exit');
  const q=result.data;
  const valid = q && q.inputMint===tokenAddress && q.outputMint===WSOL && q.inAmount===amount
    && q.swapMode==='ExactIn' && typeof q.outAmount === 'string' && /^[1-9]\d{0,19}$/.test(q.outAmount)
    && BigInt(q.outAmount) <= 18446744073709551615n && typeof q.otherAmountThreshold === 'string'
    && /^(?:0|[1-9]\d{0,19})$/.test(q.otherAmountThreshold) && BigInt(q.otherAmountThreshold) <= BigInt(q.outAmount);
  return { coverage:result.coverage, amountRaw:amount, status:valid?'quoted':result.coverage.status==='unavailable'?'no_route':'unknown',
    receivedSol:valid?units(q.outAmount,9):null,minimumReceivedRaw:valid?q.otherAmountThreshold??null:null };
}


async function traderResult(client,args,toolId) {
  const { tokenAddress, walletAddress } = args;
  const discovery = !walletAddress;
  const [mint,cg,jup,feed,pump] = await Promise.all([
    readMint(client,tokenAddress,toolId),
    reference(client,tokenAddress,toolId),
    readJupiterPrices(client,[tokenAddress],toolId),
    discovery || (toolId===KEEP && (!args.signatures || args.poolAddress)) ? market(client,args,toolId) : { coverage:[],records:[] },
    toolId===STILL ? readAccounts(client,[pumpCurveAddress(tokenAddress)],{length:115},toolId,'pump-curve') : null,
  ]);
  const curve = pump && decodePumpCurve(pump.data?.accounts?.[0],tokenAddress);
  const creator = curve?.creator ?? null;
  const historyData = await history(client,args,toolId,feed,mint.data?.decimals);
  const { movements } = historyData;
  const inventory = await currentOwners(client,toolId,args,historyData,mint.data,creator);
  const { owners } = inventory;
  const quote = toolId!==STILL && walletAddress ? await quoteBalance(client,owners[0],tokenAddress,toolId) : null;
  const coverage = [mint.coverage,cg.coverage,jup.coverage,...feed.coverage,...(pump?[pump.coverage]:[]),
    ...historyData.coverage,...inventory.coverage,...(quote?[quote.coverage]:[])];
  const price = jup.data?.get(tokenAddress);
  const decimals = mint.data?.decimals ?? movements.find((x)=>x.decimals!=null)?.decimals ?? null;
  const checks = [
    compareValues('decimals',{ solana:decimals,coingecko:cg.data?.decimals??null,jupiter:price?.decimals??null },{subject:tokenAddress}),
    compareNumbers('priceUsd',{ coingecko:cg.data?.priceUsd??null,jupiter:price?.priced?price.usdPrice:null },{tolerancePct:5,subject:tokenAddress}),
  ];
  const sources = historyData.coverage.map((x) => x.id);
  const signals = [];
  const unresolved = historyData.unavailable || historyData.failedReads || feed.rejected ||
    (discovery && (historyData.bounded || !feed.sampling)) || owners.some((x) => x.remainingRaw === null);
  const disagrees = checks.some((x) => x.agree===false);
  const unverified = !checks.some((x) => x.agree===true);
  const supported = toolId===STILL ? owners.some((x) => x.remainingRaw!==null) : movements.length>0;
  let status = unresolved || unverified || disagrees || coverage.some((c) => c.status!=='success') ? 'partial':'complete';
  if (!supported && !movements.length) {
    // A partially readable wallet page can have zero matching transfers. Keep
    // its gaps visible without claiming either a clean miss or a total outage.
    // The optional market tape is not the history index for a named wallet.
    const indexIds = discovery ? ['markets','pool-trades'] : ['wallet-history'];
    const indexFailed = coverage.some(c => indexIds.includes(c.id) && ['failed','skipped'].includes(c.status));
    if (indexFailed || (historyData.failedReads && historyData.failedReads === historyData.selected)) status='failed';
    else if (!historyData.failedReads) status='no_data';
  }
  const gaps = historyData.failedReads ? ' Could not verify '+historyData.failedReads+' of those transactions.' : '';
  signals.push(signal({id:'owner_history',severity:unresolved || !movements.length ? 'unknown':'info',core:true,
    title:'Matched '+movements.length+' owner movements in '+historyData.selected+' sampled transactions.'+gaps,
    value:{checked:historyData.selected,matched:movements.length,failedReads:historyData.failedReads},sources}));
  if (disagrees || unverified) signals.push(signal({id:'reference_check',severity:disagrees?'warning':'unknown',core:true,
    title:disagrees?'Price or decimal references disagree. Use raw unit changes.':'Independent market confirmation is unavailable.',
    sources:['coingecko-token','jupiter-price','solana.rpc.mint']}));
  const funding = movements.filter((m) => ['inflow','outflow'].includes(m.kind));
  if (funding.length) signals.push(signal({id:'unattributed_flow',severity:'unknown',core:true,
    title:'Some unit changes lack a matching swap. They may include transfers.',value:funding.length,sources}));
  const sample = {
    basis:args.signatures?'supplied signatures':walletAddress?'recent wallet references':
      toolId===KEEP?'pool senders with repeat activity first':'first and latest pool transactions',
    ...(historyData.indexedInterval !== null && {indexedInterval:historyData.indexedInterval}),
    checked:historyData.selected,matched:movements.length,unmatched:historyData.unmatched,
    failedReads:historyData.failedReads,bounded:historyData.bounded,feedCapped:Boolean(feed.capped),
    feedRejected:feed.rejected??0,poolAddress:feed.poolAddress??null,feedSignatures:feed.records.length,
  };
  const caveats = [
    'A bounded sample can miss earlier holdings, other pools, transfers and failed attempts. Each signature counts once.',
    'Buy and sell labels require opposing asset changes and a known trading program. Routed activity can include other movements.',
    'Current inventory sums confirmed accounts under this mint’s program. Finalized history can lag that snapshot.',
  ];
  const summary = { decimals,sample, owners, currentExit:quote ? { amountRaw:quote.amountRaw,status:quote.status,receivedSol:quote.receivedSol,
    minimumReceivedRaw:quote.minimumReceivedRaw,at:quote.coverage.fetchedAt } : null };
  if (quote) {
    caveats.push('This is a fresh indicative Jupiter quote at 0.5% slippage for the current balance. Historical fills may differ.');
    if (quote.status!=='quoted') signals.push(signal({ id:'current_exit',severity:quote.status==='no_route'?'warning':'unknown',core:true,
      title:quote.status==='no_route'?'Jupiter found no route for the current balance.':'The current balance could not be quoted.',sources:['current-exit'] }));
  }
  if (toolId===STILL) {
    const known = owners.filter((x) => x.remainingRaw!==null);
    const active = known.filter((x) => x.remainingRaw!=='0');
    summary.creator = creator;
    summary.mayhemEnabled = curve?.mayhem??null;
    summary.highlights = rows({ 'Checked balances':known.length,'Still holding':active.length,'Unknown':owners.length-known.length });
    const soldOut = known.filter((x) => x.remainingRaw==='0' && BigInt(x.soldRaw)>0n);
    if (soldOut.length) signals.push(signal({id:'sold_and_flat',severity:'info',title:
      soldOut.length+' observed sellers now hold zero units in checked accounts.',
      value:soldOut.map((x) => x.walletAddress),sources:[...sources,...inventory.coverage.map((x) => x.id)]}));
    signals.push(signal({id:'owner_balances',severity:known.length?'info':'unknown',core:true,title:known.length?
      active.length+' of '+known.length+' checked addresses still hold units.':'No owner balance could be confirmed.',
      value:active.length,sources:inventory.coverage.map((x) => x.id)}));
    caveats.push('First observed means earliest in the sample. Addresses may be intermediaries. Only verified Pump curves supply a creator. Up to four owners get current balance reads.');
  } else if (toolId===REPLAY) {
    const total = reconcile(movements);
    summary.accounting = total;
    summary.trades = movements;
    const seen = parsed(args.observedAt);
    const first = movements.find((m) => m.kind==='buy' && m.at);
    summary.firstBuyAfterTipSeconds = seen!==null && first ? (parsed(first.at)-seen)/1000 : null;
    summary.highlights = rows({ 'Wallet change':total ? total.walletSol+' SOL' : null,
      'Network fees':total ? total.networkFeesSol+' SOL':null,'Remaining units':owners[0]?.remaining });
    const failed = movements.filter((m) => m.kind==='failed').length;
    if (failed) signals.push(signal({id:'failed_attempts',severity:'warning',title:'Failed attempts can still cost network fees.',
      value:failed,sources}));
    caveats.push('Wallet change includes fees already. Tips include recognized Jito transfers. Refundable deposits, wrapped SOL and stablecoin changes are separate. Other transfers or app costs can remain embedded. No profit estimate.');
  } else {
    const entries = traderEntries(historyData,owners,args,feed);
    Object.assign(summary,{mode:'trader'},delaySummary(entries,args,feed.records));
    signals.push(delaySignal(summary,args,sources));
    if (args.signatures) caveats.push(historyData.indexedInterval
      ? 'The wallet index confirms this interval. Timing stops at the latest supplied transaction unless a sale already offset the entry.'
      : 'The supplied transactions do not establish a continuous wallet interval. Include all intervening signatures or use recent wallet history.');
    if (status==='complete' && (!entries.length || summary.delays.some((x) => x.unknown))) status='partial';
    caveats.push('Each observed buy starts a clock unless a later observedAt was supplied. Closed means later observed sales offset that buy plus subsequent adds. Missed transactions can change the result.',
      'Still open describes sampled units. A pool print within 15 seconds after a checkpoint provides context only. Actual historical route, slippage and copy profitability are unknown.');
  }
  if (status==='complete' && (funding.length || quote && quote.status!=='quoted' || !movements.length)) status='partial';
  return { summary,status,coverage,signals,checks,caveats,details:{ movements,referencePriceUsd:cg.data?.priceUsd??null } };
}


const schema = {
  tokenAddress:{...address,description:'Solana token mint, required for traders.'},
  walletAddress:{...address,description:'Public wallet address. Required for trade replay and LP timing.'},
  poolAddress:{...address,description:'Optional Solana market for sampling. In lp mode use a classic Meteora DLMM pool.'},
  positionAddress:{...address,description:'Optional classic DLMM position in lp mode only.'},
  limit:{type:'integer',minimum:1,maximum:LIMIT,default:LIMIT,description:'Maximum transaction lookups.'},
  signatures:{type:'array',minItems:1,maxItems:LIMIT,uniqueItems:true,items:{type:'string',pattern:'^[1-9A-HJ-NP-Za-km-z]{64,88}$'},
    description:'Specific trader transaction signatures for walletAddress, in place of recent history.'},
  delaySeconds:{type:'integer',minimum:1,maximum:3600,default:60,description:'Custom delay to compare alongside 15, 30, 60 and 120 seconds.'},
  observedAt:{type:'string',maxLength:30,description:'UTC timestamp ending in Z when the user saw the signal.'},
  mode:{type:'string',enum:['trader','lp'],default:'trader',description:'Replay observed token buys or Meteora DLMM positions.'},
  format:FORMAT_SCHEMA,
};

function definition(id,name,description,tags,required,fields,maxProviderCalls) {
  const properties = Object.fromEntries(['tokenAddress','walletAddress',...fields,'limit','format'].map((field) => [field,schema[field]]));
  const def = {
    id,name,description,kind:'playbook',playbookVersion:1,tags:['playbook','solana','wallet','trenching',...tags],
    provider:'cryptonode',sourceProviders:['solana','coingecko','jupiter'],requiredSourceProviders:['solana','coingecko'],
    sourceSelection:true,maxProviderCalls,endpoint:'POST /v1/runs',required,
    examples:[WALLET_TAPE_EXAMPLES[id]],inputSchema:{ type:'object',properties,required,additionalProperties:false },
    input:Object.fromEntries(Object.entries(properties).map(([k,v]) => [k,v.description])),
    composes:['solana.rpc.mint','solana.rpc.token_accounts','cg.onchain.token_price','jup.price',
      ...(id===KEEP?['pb.solana.lp_session']:[])],
    providerRequirements:() => ({ mode:'all',providers:['solana','coingecko'] }),
    prepare(input) {
      const args=validate(input,def);
      const {format,...subject}=args;
      if (id!==KEEP) { delete subject.mode; delete subject.delaySeconds; }
      return async (client) => {
        const r = args.mode==='lp' ? await lpDelays(client,args) : await traderResult(client,args,id);
        return playbookResult(def,{...r,format,subject:{network:'solana',...subject}});
      };
    },
  };
  return def;
}

export const WALLET_TAPE_PLAYBOOKS = [
  definition(STILL,'Who’s Still In?',
    'Check a followed wallet or sample a Solana pool. Match finalized owner balance changes to current inventory and identify the Pump creator when available.',
    ['holders','wallet tracker','creator','early buyers','still holding','positions'],['tokenAddress'],['poolAddress'],19),
  definition(REPLAY,'Replay My Trade',
    'Reconcile recent wallet activity or selected signatures. Inspect token changes, SOL cash flow, failed fees, known tips, deposits and a current exit quote when units remain.',
    ['cash flow','trade history','fees','trade replay','round trip','tips'],['tokenAddress','walletAddress'],['signatures','observedAt'],14),
  definition(KEEP,'Can I Keep Up?',
    'Measure how many observed buys or Meteora LP positions were still open after a delay. Check a wallet, or sample recent traders for a mint. Includes missed exits and gaps.',
    ['copy trading','follow','delay','missed entries','meteora','lp'],[],['mode','poolAddress','positionAddress','signatures','delaySeconds','observedAt'],21),
];

