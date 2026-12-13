// Shared by the browser and CLI. The connected assistant interprets the question.
// No arbitrary tool calls, background scans or transactions.
export const defaults = { sizeUsd: 1000, maxAgeHours: 48, minLiquidityUsd: 25000 };
const prefix = 'pb.solana.';
export const ids = { discover: prefix+'launch_triage', exit: prefix+'exit_check', safety: prefix+'token_safety', activity: prefix+'pool_move_explain' };
const warnings = data => data?.signals?.filter(s => ['critical', 'warning'].includes(s.severity)) ?? [];
const conflict = data => data?.checks?.some(c => c.agree === false);

export function classify(discovery, exit, safety, address) {
  const both = [safety, exit];
  const quote = exit?.summary.exit;
  const critical = both.some(r => r?.riskLevel === 'high' || warnings(r).some(s => s.severity === 'critical'));
  if (critical) return 'Excluded';
  if (both.some(r => !r || r.status === 'failed') || !Number.isFinite(quote?.receivedUsd)) return 'Incomplete';
  const tradeAge = Date.parse(exit.generatedAt) - Date.parse(exit.summary.lastTradeAt);
  const checks = discovery.checks.filter(c => c.subject === address);
  if (discovery.status !== 'complete' || !['mintAuthority', 'freezeAuthority'].every(field => checks.some(c => c.field === field && c.agree === true))
    || !['mintAuthority','freezeAuthority'].every(field => safety.checks.some(c => c.field === field && c.agree === true))
    || !exit.checks.some(c => c.field === 'priceUsd' && c.agree === true) || both.some(r => r.status !== 'complete' || r.riskLevel !== 'low'
    || conflict(r) || !r.checks?.length || warnings(r).length || r.signals.some(s => s.severity === 'unknown'))
    || !Number.isFinite(tradeAge) || tradeAge < 0 || tradeAge >= 86400000 || !Number.isFinite(quote.costBps) || quote.costBps >= 300
    || !Number.isFinite(quote.sizeSlippageBps) || quote.sizeSlippageBps >= 200) return 'Review';
  return 'Research';
}

export function reference(exit) {
  const values = exit?.checks.find(c => c.field === 'priceUsd')?.values;
  return values?.jupiter > 0 ? 'Jupiter' : values?.coingecko > 0 ? 'CoinGecko' : 'Unknown';
}

// A discovery scan is one Launch Triage. Only a user-selected pool gets deeper checks.
export async function scoutPools({maxAgeHours, minLiquidityUsd, minVolume24hUsd, dexId, focus}, run) {
  const discovery = await run(ids.discover, {
    maxAgeHours, minLiquidityUsd, limit:5,
    ...(dexId && {dexId}),
    ...(focus && {focus}),
    ...(minVolume24hUsd != null && {minVolume24hUsd}),
  });
  if (discovery.status === 'failed' || !Array.isArray(discovery.summary?.shortlist)) {
    throw Error('Pool discovery unavailable. Please try later.');
  }
  return discovery;
}

export async function inspectPool(discovery, poolAddress, sizeUsd, run) {
  const pool = discovery.summary.shortlist.find(p=>p.poolAddress === poolAddress);
  if (!poolAddress || !pool?.baseToken?.address) throw Error('Choose a pool with a known token.');
  if (!Number.isFinite(sizeUsd) || sizeUsd < 10 || sizeUsd > 1000000) throw Error('Choose a size from $10 to $1,000,000.');
  const tokenAddress = pool.baseToken.address;
  // Pool Move uses the last closed UTC hour. A brand-new pool may not have existed then.
  const hour = 3600000;
  const openedThisHour = Date.parse(pool.createdAt) >= Math.floor(Date.now()/hour)*hour;
  const read = async (id,args) => {
    try { return await run(id,args); }
    catch { return null; }
  };
  const [safety,activity,exit] = await Promise.all([
    read(ids.safety,{tokenAddress}),
    openedThisHour ? undefined : read(ids.activity,{poolAddress,lookbackHours:1}),
    read(ids.exit,{tokenAddress,exitTo:'USDC',sizeUsd}),
  ]);
  const base = activity?.summary?.pool?.baseTokenAddress;
  if (base && base !== tokenAddress) throw Error('Pool and token addresses disagree. Scan again.');
  return {pool,tokenAddress,safety,activity,exit};
}

export async function investigate(input, run, update = () => {}) {
  const { sizeUsd, maxAgeHours, minLiquidityUsd } = { ...defaults, ...input };
  if (!Number.isFinite(sizeUsd) || sizeUsd < 10 || sizeUsd > 1000000) throw Error('Choose a size from $10 to $1,000,000.');
  update('Screening recent Solana pools with CoinGecko…');
  const discovery = await run(ids.discover, { maxAgeHours, minLiquidityUsd, limit: 3 });
  if (discovery.status === 'failed' || !Array.isArray(discovery.summary?.shortlist)) throw Error('Pool discovery unavailable. Please try later.');
  const rows = [], seen = new Set();
  let investigated = 0;
  for (const pool of discovery.summary.shortlist.slice(0, 3)) {
    const tokenAddress = pool.baseToken?.address;
    const reason = !tokenAddress ? 'Missing mint' : seen.has(tokenAddress) ? 'Duplicate mint'
      : pool.riskLevel !== 'low' ? pool.signals?.[0]?.title || 'Did not pass the first screen'
      : investigated >= 2 ? 'Two-token limit' : null;
    if (reason) rows.push({ pool, reason, decision:'Skipped' });
    else {
      seen.add(tokenAddress);
      investigated++;
      rows.push({ pool, tokenAddress });
    }
  }
  const candidates = rows.filter(r => r.tokenAddress);
  if (investigated) update('Checking token controls and requesting sell quotes for ' + candidates.map(r=>r.pool.baseToken.symbol).join(' and ') + '…');
  const attempt = async (row, name, id, args) => {
    try { return await run(id, args); } catch (error) {
      (row.missing ??= []).push(name + ' unavailable. ' + error.message);
      return null;
    }
  };
  await Promise.all(candidates.map(async row => {
    const { tokenAddress } = row;
    const [exit, safety] = await Promise.all([
      attempt(row, 'Exit Check', ids.exit, {tokenAddress, sizeUsd, exitTo:'USDC'}),
      attempt(row, 'Token Safety', ids.safety, {tokenAddress}),
    ]);
    const flags = [...warnings(safety), ...warnings(exit)];
    const decision = classify(discovery,exit,safety,tokenAddress);
    Object.assign(row, { exit, safety, decision,
      reason: flags.find(s=>s.severity === 'critical')?.title ?? flags[0]?.title
        ?? (!safety || !exit ? 'A check was unavailable.' : conflict(safety) || conflict(exit) ? 'Sources disagree.'
          : !exit.summary.lastTradeAt ? 'Last trade time unknown.' : decision === 'Review' ? 'Some checks are missing or inconclusive.' : null) });
  }));
  const follow = candidates.find(r=>r.pool.poolAddress && warnings(r.safety).some(s=>['organic_activity','jupiter_suspicious'].includes(s.id)));
  if (follow) {
    update('Activity was flagged. Checking a sample of ' + follow.pool.baseToken.symbol + ' trades on Solana…');
    follow.activity = await attempt(follow, 'Pool Move', ids.activity, {poolAddress:follow.pool.poolAddress,lookbackHours:1});
  }
  const incomplete = !['complete','no_data'].includes(discovery.status) || candidates.some(r=>!r.exit || !r.safety ||
    r.exit.status !== 'complete' || r.safety.status !== 'complete' || r.decision === 'Incomplete');
  return { discovery, rows, investigated, incomplete, sizeUsd, qualified:rows.filter(r=>r.decision==='Research').length };
}

export async function compareSize(row, run) {
  const amount = row.exit?.summary.position.tokens;
  if (!(amount > 0)) throw Error('Token quantity unavailable.');
  const quote = n => run(ids.exit, {tokenAddress:row.tokenAddress, exitTo:'USDC', amount:Number(n.toFixed(6))});
  // Reprice both quantities together. Never interpolate from a full-size quote.
  const [full, tenth] = await Promise.all([quote(amount),quote(amount / 10)]);
  return {full, tenth};
}

export function recorded(sample) {
  return async (id, args) => {
    const data = Object.values(sample).find(d => d.playbook.id === id &&
      Object.entries(args).every(([key,value])=>{
        const actual = (d.subject.policy ?? d.subject)[key];
        return actual === value || (key === 'amount' && Math.abs(actual - value) < 0.00001);
      }));
    if (!data) throw Error('No recording for those settings.');
    return data;
  };
}

// A failed or unverifiable receipt is never used to clear a candidate.
export function liveRunner(request) {
  return async (playbookId, args) => {
    let {run} = await request('/v1/playbooks/run', {playbookId, arguments:args, maxCostMicros:0});
    for (let i=0; run.status === 'running' && i<8; i++) {
      await new Promise(resolve=>setTimeout(resolve, 750));
      ({run} = await request('/v1/runs/'+encodeURIComponent(run.id)));
    }
    const data = run.result?.data;
    if (run.mode === 'test') throw Error('This investigation requires a live result. This receipt contains simulated data.');
    if (!data || data.playbook?.id !== playbookId || !run.attestation || run.status === 'failed') throw Error('No signed result available.');
    const subject = data.subject?.policy ?? data.subject;
    if (Object.entries(args).some(([field,value]) => subject?.[field] !== value)) {
      throw Error('Unexpected result inputs.');
    }
    const verified = await request('/v1/attestations/verify',{attestation:run.attestation,result:run.result});
    if (!verified.valid || !verified.resultMatches) throw Error('Receipt verification failed.');
    const age = Date.now() - Date.parse(data.generatedAt);
    if (!Number.isFinite(age) || Math.abs(age) > 120000) throw Error('This result is too old. Check your clock and try again.');
    return {...data, runId:run.id};
  };
}

export function client(origin, headers, signal) {
  return async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(origin+path, {method, credentials:'same-origin', redirect:'error',cache:'no-store',
      signal:AbortSignal.any([AbortSignal.timeout(25000), ...(signal ? [signal] : [])]),
      headers:{...headers,...(body && {'Content-Type':'application/json'}),...(path==='/v1/playbooks/run' && {'Idempotency-Key':crypto.randomUUID()})},
      body:body ? JSON.stringify(body) : undefined});
    if (response.status === 204) return null;
    const result = await response.json();
    if (!response.ok) throw Error(result.error?.message || 'Request unavailable. Please try again.');
    return result;
  };
}
