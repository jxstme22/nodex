import { WSOL } from '../solana-programs.mjs';
import { compareValues, round, signal } from './contract.mjs';
import { readAccounts, readMint, toRaw } from './sources.mjs';
import { iso, readList, readTape, rows, rawUnits, sale, sampleHolders, verifyTrades } from './trench-market.mjs';
import { decodePumpCurve, pumpCurveAddress, verifyPumpPool } from './trench-pump.mjs';

const distinct = (rows) => [...new Set(rows.map((r) => r.sender))];
const total = (rows) => round(rows.reduce((n, r) => n + r.volume, 0), 4);
function median(rows) {
  if (!rows.length) return null;
  const v = rows.map((r) => r.volume).sort((a, b) => a - b);
  const i = Math.floor(v.length / 2);
  return round(v.length % 2 ? v[i] : (v[i - 1] + v[i]) / 2, 4);
}

function examine(tape, start, interval, minimum) {
  const buckets = [[], [], []];
  for (const row of tape.rows) {
    const index = Math.floor((row.time - start) / interval);
    if (index >= 0 && index < 3) buckets[index].push(row);
  }
  const buys = buckets.map((trades) => trades.filter((r) => r.buy && r.volume >= minimum && r.volume > 0));
  const windows = buys.map((activity, index) => {
    const sells = buckets[index].filter((r) => !r.buy);
    return {
      from: iso(start + interval * index), until: iso(start + interval * (index + 1)),
      buyCount: activity.length, buyers: distinct(activity).length, medianBuyUsd: median(activity),
      buyUsd: total(activity), sellCount: sells.length, sellUsd: total(sells),
    };
  });
  // Even dust in earlier windows makes a returning address ineligible as "new".
  const previous = new Set(distinct(tape.observedBuys.filter((r) => r.time < start + 2 * interval)));
  const recent = distinct(buys[2]);
  const newcomers = recent.filter((owner) => !previous.has(owner));
  return { windows, recent, newcomers, lastBuy: buys[2].at(-1), evidence: buckets.flat() };
}

function reasonFor(result) {
  const [first, middle, last] = result.windows;
  if (result.unavailable) return 'Trade history is unavailable.';
  if (result.historyLimited) return 'The trade page cannot cover all three windows.';
  if (result.ambiguousFlow) return 'Mixed or anomalous fills could change the observed buying or selling pressure.';
  if (first.buyCount < 2 || last.buyCount < 2 || first.buyCount <= middle.buyCount || last.buyCount <= middle.buyCount) return 'No clear lull followed by a recovery in buy count.';
  if (last.buyUsd <= middle.buyUsd || last.sellUsd > last.buyUsd) return 'New buying did not outpace the lull and recent selling.';
  if (result.newBuyers < 2) return 'Fewer than two new buy senders in the latest window.';
  if (!result.launchVerified) return 'The launch venue and pool could not be verified.';
  if (result.controls !== 'clear') return 'Mint or transfer control checks are incomplete or show risk.';
  if (!result.finalized) return 'The recent trades could not all be verified as finalized.';
  if (result.retainedBuyers === null || result.retainedBuyers < 2) return 'Fewer than two new senders have a verified current balance.';
  if (result.exit?.status !== 'quoted') return result.exit?.status === 'no_route' ? 'No Jupiter exit route at this size.' : 'No fresh exit quote for this pool.';
  if (result.exit.minimumSol === '0' || Math.abs(result.exit.priceImpactPct) >= 10) return 'The quoted minimum is zero or impact is at least 10%.';
  return null;
}

async function inspect(client, toolId, pool, opts, end, chain) {
  const { mint, poolAddress, venue } = pool;
  const interval = opts.windowMinutes * 60_000;
  const start = end - interval * 3;
  const curve = decodePumpCurve(chain.get(pumpCurveAddress(mint)), mint);
  const verified = venue === 'pump-fun'
    ? curve && !curve.complete && curve.quoteMint === WSOL && curve.address === poolAddress
    : curve?.complete && curve.quoteMint === WSOL && verifyPumpPool(chain.get(poolAddress), mint);
  const [token, tape] = await Promise.all([
    readMint(client, mint, toolId, 'mint:' + mint),
    readTape(client, toolId, pool, 'trades:' + poolAddress, end),
  ]);
  const { windows, recent, newcomers, lastBuy, evidence } = examine(tape, start, interval, opts.minTradeUsd);
  // A user can supply an exact atomic size. Otherwise probe approximately $10, calculated separately per mint.
  const probe = 10 / pool.priceUsd;
  const decimals = token.data?.decimals;
  const amountRaw = opts.amountRaw ?? (probe * 10 ** decimals < 2 ** 64 ? toRaw(probe, decimals) : null);
  const [proof, sample, exit] = await Promise.all([
    verifyTrades(client, toolId, 'proof:' + poolAddress, evidence, poolAddress),
    sampleHolders(client, toolId, 'balances:' + poolAddress, token.data, newcomers),
    rawUnits(amountRaw) && amountRaw !== '0' ? sale(client, toolId, mint, amountRaw, 50, 'exit:' + poolAddress) : null,
  ]);
  const controls = token.data?.address !== mint ? 'unknown' : token.data.mintAuthority || token.data.freezeAuthority
    || token.data.extensions?.some((e) => ['transferHook', 'transferFeeConfig', 'permanentDelegate', 'nonTransferable', 'defaultAccountState', 'pausableConfig'].includes(e.type)) ? 'review' : 'clear';
  const retained = sample.balances.filter((b) => b.state === 'initialized' && b.amountRaw !== '0');
  const validBalances = sample.coverage?.status === 'success' && evidence.every(x => sample.slot >= x.slot)
    && sample.balances.every(b => b.state !== 'unknown');
  const result = {
    ...pool, launchVerified: Boolean(verified), mayhem: curve?.mayhem ?? null, controls, windows,
    unavailable: tape.missing, historyLimited: tape.startsAfter(start), ambiguousFlow: tape.hasExcludedSince(start), quality: tape.quality,
    buyCounts: windows.map((w) => w.buyCount), newBuyers: newcomers.length, returningBuyers: recent.length - newcomers.length,
    lastBuyAt: lastBuy ? iso(lastBuy.time) : null,
    retainedBuyers: validBalances ? retained.length : newcomers.length ? null : 0,
    checkedAccounts: sample.balances.length, finalized: evidence.length > 0 && proof.verified === evidence.length,
    exit: exit?.value ?? null,
  };
  const reason = reasonFor(result);
  const coverage = [token, tape, proof, sample, exit].flatMap((r) => r?.coverage ? [r.coverage] : []);
  const checks = [compareValues('poolAddress', { coingecko: poolAddress, solana: verified ? poolAddress : null }, { subject: mint }), ...proof.checks];
  return {
    result: { ...result, accepted: reason === null, reason: reason ?? 'Renewed buying with verified balances and a current route.' },
    checks, coverage, details: { mint, sampledBalances: sample.balances, slot: sample.slot },
  };
}

// At most 17 requests. One screen, one venue account batch, then up to five calls on each of three pools.
export async function assessWave(client, toolId, opts) {
  const now = Date.now();
  const end = Math.floor(now / 60_000) * 60_000;
  const venues = opts.venue === 'any' ? ['pump-fun', 'pumpswap'] : [opts.venue];
  const feed = await readList(client, toolId, 'screen', '/onchain/pools/megafilter', {
    networks: 'solana', pool_created_hour_max: Math.ceil(opts.maxAgeMinutes / 60),
    quote_token_addresses: WSOL, dexes: venues.join(','), page: 1, sort: 'm5_trending',
    include: 'base_token,quote_token,dex',
  });
  const seen = new Set();
  const eligible = (feed.data ?? []).filter((p) => {
    const time = Date.parse(p.createdAt);
    if (!venues.includes(p.venue) || p.quoteMint !== WSOL || !Number.isFinite(time) || seen.has(p.mint)
      || time > end - 3 * opts.windowMinutes * 60_000 || now - time > opts.maxAgeMinutes * 60_000) return false;
    seen.add(p.mint);
    return true;
  });
  const chosen = eligible.slice(0, 3);
  const addresses = [...new Set(chosen.flatMap((p) => [pumpCurveAddress(p.mint), p.poolAddress]))];
  const chain = addresses.length ? await readAccounts(client, addresses, { length: 115 }, toolId, 'venues') : null;
  const accounts = new Map((chain?.data?.accounts ?? []).map((a) => [a.address, a]));
  const inspected = await Promise.all(chosen.map((p) => inspect(client, toolId, p, opts, end, accounts)));
  const coverage = [feed.coverage, ...(chain ? [chain.coverage] : []), ...inspected.flatMap((r) => r.coverage)];
  const checks = inspected.flatMap((r) => r.checks);
  const pools = inspected.map((r) => r.result);
  const shortlist = pools.filter((r) => r.accepted).map((r) => r.mint);
  const limited = coverage.some((x) => x.status !== 'success') || checks.some((x) => x.agree !== true)
    || pools.some((x) => x.historyLimited || x.retainedBuyers === null || x.controls === 'unknown'
      || !x.finalized || x.exit?.status !== 'quoted' || x.quality.multiLegExcluded || x.quality.anomalousExcluded);
  const status = !feed.data ? 'failed' : !chosen.length ? 'no_data' : limited ? 'partial' : 'complete';
  const signals = [
    signal({ id: 'wave_screen', core: true, severity: status === 'complete' ? 'info' : 'unknown', value: shortlist.length,
      title: pools.length ? `${shortlist.length} of ${pools.length} pools passed the rebound checks.` : 'No eligible pool could be examined in this sample.',
      sources: coverage.map((x) => x.id) }),
  ];
  if (pools.some((p) => p.mayhem)) signals.push(signal({ id: 'wave_mayhem', severity: 'warning',
    title: 'A sampled curve has Mayhem enabled. Some volume can be automated.', sources: ['venues'] }));
  return {
    status, signals, coverage, checks, subject: { network: 'solana', ...opts },
    summary: {
      highlights: rows({ 'Pools checked': pools.length, 'Met criteria': shortlist.length, 'Windows': `3 × ${opts.windowMinutes} min` }),
      shortlist, pools, scanned: feed.data?.length ?? null, eligible: eligible.length, end: iso(end),
    },
    caveats: [
      'First three eligible distinct mints from one five-minute trending page. Windows end at the last UTC minute boundary. The minimum USD filter applies to buys only.',
      'New means no earlier buy in up to 300 records. Multi-leg and flagged trades are excluded. Senders can include bots and intermediaries.',
      'At most ten associated accounts are sampled per pool. Current balances can include other transfers. A rebound is descriptive and may have ended.',
      opts.amountRaw ? 'All exit quotes use the same raw token quantity.' : 'Exit probes target about $10 at each pool price. They are indicative quotes.',
    ],
    details: { accounts: inspected.map((r) => r.details) },
  };
}
