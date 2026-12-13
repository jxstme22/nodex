import { WSOL } from '../solana-programs.mjs';
import { compareValues, invalid, number, round, signal } from './contract.mjs';
import { attempt, readAccounts, readMint } from './sources.mjs';
import { authoritySignal, extensionSignals, flag } from './token-safety.mjs';
import { CG, iso, key, readList, readPools, readTape, rows, sale, sampleHolders, verifyTrades, quoteSignal } from './trench-market.mjs';
import { decodePumpCurve, pumpCurveAddress, pumpPool, verifyPumpPool } from './trench-pump.mjs';

export function parseCall({ query, seenAt, amountRaw }) {
  if (typeof query !== 'string' || query.length > 128 || query.trim().length < 2) throw invalid('Provide a mint, token name or Pump.fun coin link.');
  const input = query.trim();
  // No outbound requests to user-supplied URLs. Never forward a post or URL to search.
  const link = input.match(/^https:\/\/(?:www\.)?pump\.fun\/coin\/([1-9A-HJ-NP-Za-km-z]{32,44})\/?(?:\?[^#\s]*)?$/);
  const tokenAddress = link?.[1] ?? (key(input) ? input : null);
  if (tokenAddress === WSOL || (tokenAddress ? !key(tokenAddress) : !/^\$?[\p{L}\p{N}][\p{L}\p{N}_. -]{1,30}$/u.test(input))) {
    throw invalid('Use a valid token mint, Pump.fun coin link, or a short name or ticker.');
  }
  if (seenAt !== undefined && (typeof seenAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(seenAt)
    || !Number.isFinite(Date.parse(seenAt)) || iso(Date.parse(seenAt)).slice(0, 19) !== seenAt.slice(0, 19) || Date.parse(seenAt) > Date.now())) {
    throw invalid('seenAt must be a past ISO timestamp in UTC.');
  }
  return { query: tokenAddress ?? input, tokenAddress, seenAt: seenAt ?? null, amountRaw: amountRaw ?? null, pumpLink: !!link };
}

async function unresolved(client, toolId, subject) {
  const list = await readList(client, toolId, 'search', '/onchain/search/pools',
    { query: subject.query.replace(/^\$/, ''), network: 'solana', page: 1, include: 'base_token,quote_token,dex' });
  const candidates = [...new Map((list.data ?? []).map((p) => [p.mint, p])).values()].slice(0, 5);
  const mintReads = await Promise.all(candidates.map((p) => readMint(client, p.mint, toolId, 'mint:' + p.mint)));
  const checks = candidates.map(({ mint }, i) => compareValues('candidateMint', {
    coingecko: mint, solana: mintReads[i].data?.address ?? null,
  }, { subject: mint, note: 'A valid mint cannot prove the identity of a social post.' }));
  return {
    subject, status: list.data ? candidates.length ? 'partial' : 'no_data' : 'failed',
    signals: [signal({ id: 'call_identity', severity: 'unknown', core: true, title: 'Confirm the exact mint before investigating a tip. Names alone are ambiguous.', sources: ['search'] })],
    checks, coverage: [list, ...mintReads].map((x) => x.coverage),
    summary: {
      resolution: 'unresolved', highlights: rows({ 'Distinct mints shown': candidates.length, 'Next step': 'Confirm the mint' }),
      candidates: candidates.map((p, i) => ({ ...p, mintVerified: checks[i].agree === true })),
    },
    caveats: ['Search results cover up to five candidate mints from the first page. No candidate was automatically selected.'],
  };
}

async function launchState(client, id, mint, source) {
  const curveAddress = pumpCurveAddress(mint);
  const curveRead = await readAccounts(client, [curveAddress], { length: 115 }, id, 'pump-curve');
  const account = curveRead.data?.accounts[0];
  const curve = decodePumpCurve(account, mint);
  const reads = [curveRead];
  const checks = [];
  let migrationPool = null;
  let status = account?.exists === false ? 'no_curve' : 'unknown';
  if (curve) {
    status = curve.complete ? 'curve_complete' : 'on_curve';
    if (curve.complete) {
      const quote = curve.quoteMint ?? WSOL;
      const address = pumpPool(mint, quote).address;
      const pool = await readAccounts(client, [address], { length: 107 }, id, 'pump-pool');
      reads.push(pool);
      if (verifyPumpPool(pool.data?.accounts[0], mint, quote)) {
        migrationPool = address;
        status = 'migration_pool_verified';
      }
    }
  }
  const expected = curve?.complete ? migrationPool : curve?.address;
  const venue = curve?.complete ? 'pumpswap' : 'pump-fun';
  const reported = source.data?.find((p) => p.mint === mint && p.venue === venue && p.poolAddress === expected);
  if (curve) checks.push(compareValues('launchPool', { coingecko: reported?.poolAddress ?? null, solana: expected ?? null },
    { note: 'Matching canonical account in the indexed markets. An unlisted pool is unknown.' }));
  return { reads, checks, state: { status, curve, migrationPool } };
}

function activity(tape, intervalStart, now) {
  const start = intervalStart ?? now - 300_000;
  const trades = tape.rows.filter((r) => r.time >= start);
  const buy = trades.filter((r) => r.buy), sell = trades.filter((r) => !r.buy);
  const volume = (list) => round(list.reduce((sum, x) => sum + x.volume, 0), 4);
  const first = trades.find((r) => r.price > 0), last = trades.findLast((r) => r.price > 0);
  return {
    from: iso(start), until: iso(now), historyLimited: tape.startsAfter(start), ambiguousFlow: tape.hasExcludedSince(start), ...tape.quality,
    buys: buy.length, sells: sell.length, buySenders: new Set(buy.map((r) => r.sender)).size,
    buyUsd: volume(buy), sellUsd: volume(sell), latestTradeAt: trades.length ? iso(trades.at(-1).time) : null,
    firstObservedAt: first ? iso(first.time) : null, firstPriceUsd: first?.price ?? null, lastPriceUsd: last?.price ?? null,
    observedChangePct: first && last && last.time > first.time ? round((last.price / first.price - 1) * 100) : null,
  };
}

export async function assessCall(client, toolId, args) {
  const subject = { network: 'solana', ...args };
  const mint = subject.tokenAddress;
  if (!mint) return unresolved(client, toolId, subject);
  const now = Date.now();
  const [markets, onchain, info] = await Promise.all([
    readPools(client, toolId, mint), readMint(client, mint, toolId),
    attempt({ id: 'cg.onchain.token_info', provider: 'coingecko' }, () => client.get(`${CG}/tokens/${mint}/info`, {}, { toolId })),
  ]);
  const infoAttrs = info.data?.data?.attributes;
  const token = infoAttrs?.address === mint ? infoAttrs : null;
  const candidates = (markets.data ?? []).filter((p) => p.mint === mint);
  const launch = await launchState(client, toolId, mint, markets);
  const { curve, migrationPool } = launch.state;
  const checks = [
    compareValues('mint', { solana: onchain.data?.address ?? null, coingecko: infoAttrs?.address ?? candidates[0]?.mint ?? null }),
    compareValues('decimals', { solana: onchain.data?.decimals ?? null, coingecko: number(token?.decimals) }), ...launch.checks,
  ];
  const controls = [authoritySignal('mint', onchain.data, token?.mint_authority),
    authoritySignal('freeze', onchain.data, token?.freeze_authority), ...extensionSignals(onchain.data)];
  const matched = checks[0].agree === true && (!args.pumpLink || !!curve);
  const signals = [...controls, signal({ id: 'call_identity', core: true, severity: matched ? 'info' : 'unknown',
    title: matched ? 'Solana and CoinGecko recognize the supplied mint.' : 'The supplied mint or launch link is not independently verified.',
    sources: ['solana.rpc.mint', 'cg.onchain.token_info', 'markets'] })];
  if (checks.some((x) => x.agree === false)) signals.push(signal({ id: 'call_conflict', severity: 'warning',
    title: 'The token identifiers or decimals disagree across sources.', sources: ['solana.rpc.mint', 'cg.onchain.token_info'] }));
  if (flag(token?.is_honeypot)) signals.push(signal({ id: 'call_honeypot', severity: 'critical', title: 'CoinGecko flags a possible honeypot.', sources: ['cg.onchain.token_info'] }));
  if (curve?.mayhem) signals.push(signal({ id: 'call_mayhem', severity: 'warning', title: 'Mayhem is enabled. Activity can include automated trades.', sources: ['pump-curve'] }));

  // Observe both phases separately. A completed curve never stands in for the live pool.
  const phases = [];
  if (curve) phases.push({ poolAddress: curve.address, mint, quoteMint: curve.quoteMint ?? WSOL, venue: 'pump-fun' });
  if (migrationPool) phases.push({ poolAddress: migrationPool, mint, quoteMint: curve.quoteMint ?? WSOL, venue: 'pumpswap' });
  else if (!curve || curve.complete) {
    const active = candidates.find((p) => p.venue !== 'pump-fun');
    if (active) phases.push(active);
  }
  const tapes = await Promise.all(phases.map((p, i) => readTape(client, toolId, p, 'trades:' + i, now)));
  const observed = tapes.flatMap((t) => t.rows).sort((a, b) => a.time - b.time);
  const firstBuyers = [...new Set(observed.filter((x) => x.buy).map((x) => x.sender))].slice(0, 8);
  const [verification, holdings, exit] = await Promise.all([
    verifyTrades(client, toolId, 'signatures', observed, mint),
    sampleHolders(client, toolId, 'balances', onchain.data, curve?.creator ? [curve.creator, ...firstBuyers] : firstBuyers),
    args.amountRaw && matched ? sale(client, toolId, mint, args.amountRaw, 50, 'exit') : null,
  ]);
  if (exit) signals.push(quoteSignal(exit.value, 'exit'));
  checks.push(...verification.checks);
  const seen = args.seenAt ? Date.parse(args.seenAt) : null;
  const windows = tapes.map((t, i) => ({ poolAddress: phases[i].poolAddress, venue: phases[i].venue,
    ...(t.missing ? { historyLimited: true, unavailable: true } : activity(t, seen, now)) }));
  const traded = windows.some((w) => w.buys + w.sells > 0);
  const limited = windows.some((w) => w.historyLimited || w.ambiguousFlow);
  const balances = holdings.balances.filter((b) => firstBuyers.includes(b.owner));
  const current = holdings.coverage?.status === 'success' && observed.every(x => holdings.slot >= x.slot);
  const holding = current && balances.every(b => b.state !== 'unknown')
    ? balances.filter((b) => b.amountRaw && b.amountRaw !== '0').length : null;
  const incomplete = limited || !traded || !token || !matched || checks.some((x) => x.agree !== true)
    || (firstBuyers.length && holding === null) || observed.length > verification.verified
    || (curve?.complete && !migrationPool) || (exit && exit.value.status !== 'quoted') || launch.state.status === 'unknown';
  if (incomplete) signals.push(signal({ id: 'call_coverage', core: true, severity: 'unknown',
    title: 'Some launch, timing or verification evidence is missing. The first observed buyers may have arrived late.',
    sources: ['markets', 'pump-curve', ...tapes.map((t) => t.coverage.id)] }));
  const coverage = [markets, onchain, info, ...launch.reads, ...tapes, verification, holdings, exit].flatMap((r) => r?.coverage ? [r.coverage] : []);
  const status = !onchain.data && !token && !candidates.length ? 'failed'
    : incomplete || coverage.some((r) => r.status !== 'success') ? 'partial' : 'complete';
  return {
    subject, status, signals, coverage, checks,
    summary: {
      highlights: rows({ Mint: matched ? 'Matched' : 'Unresolved', Launch: launch.state.status.replaceAll('_', ' '),
        'Sampled buyers': firstBuyers.length, 'With a balance': holding }),
      resolution: matched ? 'mint_matched' : 'unresolved', candidates: candidates.slice(0, 5), launch: launch.state,
      elapsedSeconds: seen === null ? null : Math.floor((now - seen) / 1000),
      windows, sampledBuyers: firstBuyers.length, buyersWithBalance: holding,
      creatorBalanceRaw: current ? holdings.balances.find((b) => b.owner === curve?.creator)?.amountRaw ?? null : null,
      exit: exit?.value ?? null,
    },
    caveats: [
      'Identity is the supplied mint only. This does not authenticate a social post. Activity covers each selected pool separately since the tip or over five minutes.',
      'First observed senders come from at most 300 recent records per pool. Multi-leg and anomalous rows are omitted. An associated balance can reflect other transfers.',
      'A completed curve and matching canonical pool verify the migration state, not the exact migration time.',
    ],
    details: { balances: holdings.balances, balanceSlot: holdings.slot, firstBuyers, mint: onchain.data, symbol: token?.symbol ?? null },
  };
}
