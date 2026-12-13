import { pubkeyBytes } from './solana-programs.mjs';

export const POOL_LIQUIDITY_EVENT = 'pool.liquidity_drop';
export const DEFAULT_POOL_LIQUIDITY_THRESHOLD_BPS = 2000;

// Compare consecutive observations only. Never infer sales from missing wallets,
// new positions from a rolling sample, or a liquidity change from a missing price.
export const eventTypes = {
  'playbook.completed': ['Playbook result', 'A new settled report for the same input, including partial and no-data reports.'],
  'playbook.warning': ['New warnings', 'A signal became a warning or escalated to critical.'],
  'token.liquidity_drop': ['Liquidity fell', 'Observed USD liquidity fell at least 20% across the same number of observed pools. Price moves can also cause this.', 'token_safety'],
  'pool.new_launch': ['New pool shortlisted', 'Launch Triage shortlisted a Solana pool whose reported creation time falls between checks.', 'launch_triage'],
  [POOL_LIQUIDITY_EVENT]: ['Pool liquidity fell', 'CoinGecko reported lower USD liquidity for the same pool and pair on a later fetch. Defaults to a drop of at least 20%. Price moves can also cause this.', 'pool_move_explain'],
  'trench.buyer_exit': ['Observed buyer exit', 'A previously funded buyer has additional sampled sales and a later zero balance.', 'still_in'],
  'meteora.position_opened': ['Newly funded position', 'A classic DLMM position opened and received funding since the last check.', 'lp_session'],
  'meteora.out_of_range': ['Range crossed', 'The checked bin range went from in range to out of range.', 'reset_or_wait'],
};

export function matchesTool(name, toolId) {
  const suffix = eventTypes[name][2];
  return suffix ? toolId === 'pb.solana.' + suffix : toolId.startsWith('pb.solana.');
}

const rows = value => Array.isArray(value) ? value : [];
const raw = value => typeof value === 'string' && /^\d{1,80}$/.test(value);
const levels = { warning:1, critical:2 };
const address = value => typeof value === 'string' && value.length >= 32 && value.length <= 44 && pubkeyBytes(value) !== null;
const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;

export function changes(name, before, after, thresholdBps = DEFAULT_POOL_LIQUIDITY_THRESHOLD_BPS) {
  const a = before.result.data;
  const b = after.result.data;
  const prev = a.summary ?? {};
  const next = b.summary ?? {};
  switch (name) {
    case 'playbook.completed': return {};
    case 'playbook.warning': {
      const prior = new Map(rows(a.signals).map(s => [s.id, s.severity]));
      const warnings = rows(b.signals).filter(s => levels[s.severity] > (levels[prior.get(s.id)] ?? 0))
        .map(({id,severity}) => ({id,severity}));
      if (warnings.length) return { warnings };
      break;
    }
    case 'token.liquidity_drop': {
      const { totalUsd:fromUsd, poolsObserved } = prev.liquidity ?? {};
      const { totalUsd:toUsd, poolsObserved:count } = next.liquidity ?? {};
      if (Number.isFinite(fromUsd) && fromUsd > 0 && Number.isFinite(toUsd) && toUsd >= 0 &&
          poolsObserved > 0 && count === poolsObserved && toUsd <= fromUsd * 0.8) {
        return { fromUsd, toUsd, poolsObserved, dropPct:Math.round(10000 * (1 - toUsd / fromUsd)) / 100 };
      }
      break;
    }
    case 'pool.new_launch': {
      const prior = new Set(rows(prev.shortlist).map(pool => pool?.poolAddress));
      const pools = [];
      const start = timestamp(before.finishedAt);
      const end = timestamp(after.finishedAt);
      for (const pool of rows(next.shortlist)) {
        const { poolAddress, baseToken, createdAt, name, dex, liquidityUsd, riskLevel } = pool ?? {};
        const created = timestamp(createdAt);
        if (!address(poolAddress) || prior.has(poolAddress) || !address(baseToken?.address) ||
            !(created > start && created <= end)) continue;
        prior.add(poolAddress);
        pools.push({ poolAddress, tokenAddress:baseToken.address, createdAt, name, dex, liquidityUsd, riskLevel });
      }
      if (pools.length) return { pools };
      break;
    }
    case POOL_LIQUIDITY_EVENT: {
      const { poolAddress } = b.subject ?? {};
      const { baseTokenAddress, quoteTokenAddress, reserveUsd:fromUsd } = prev.pool ?? {};
      const { reserveUsd:toUsd } = next.pool ?? {};
      const priorRead = rows(a.coverage).find(row => row.id === 'coingecko_pool' && row.status === 'success');
      const currentRead = rows(b.coverage).find(row => row.id === 'coingecko_pool' && row.status === 'success');
      if (address(poolAddress) && poolAddress === a.subject?.poolAddress &&
          address(baseTokenAddress) && address(quoteTokenAddress) && baseTokenAddress !== quoteTokenAddress &&
          baseTokenAddress === next.pool?.baseTokenAddress && quoteTokenAddress === next.pool?.quoteTokenAddress &&
          timestamp(currentRead?.fetchedAt) > timestamp(priorRead?.fetchedAt) &&
          Number.isFinite(fromUsd) && fromUsd > 0 && Number.isFinite(toUsd) && toUsd >= 0 && toUsd < fromUsd &&
          toUsd <= fromUsd * ((10000 - thresholdBps) / 10000)) {
        return { poolAddress, baseTokenAddress, quoteTokenAddress, fromUsd, toUsd,
          dropPct:Math.round(10000 * (1 - toUsd / fromUsd)) / 100, source:'CoinGecko', fetchedAt:currentRead.fetchedAt,
          ...(thresholdBps !== DEFAULT_POOL_LIQUIDITY_THRESHOLD_BPS && {thresholdBps}) };
      }
      break;
    }
    case 'trench.buyer_exit': {
      const prior = new Map(rows(prev.owners).map(o => [o.walletAddress, o]));
      const wallets = rows(next.owners).filter(o => {
        const old = prior.get(o.walletAddress);
        return old && raw(old.boughtRaw) && BigInt(old.boughtRaw) > 0n && raw(old.remainingRaw) &&
          BigInt(old.remainingRaw) > 0n && o.remainingRaw === '0' &&
          Number.isSafeInteger(o.balanceSlot) && Number.isSafeInteger(old.balanceSlot) && o.balanceSlot > old.balanceSlot &&
          raw(o.soldRaw) && raw(old.soldRaw) && BigInt(o.soldRaw) > BigInt(old.soldRaw);
      }).map(o => o.walletAddress);
      if (wallets.length) return { wallets };
      break;
    }
    case 'meteora.position_opened': {
      const prior = new Set(rows(prev.positions).map(p => p.position));
      const positions = rows(next.positions).filter(p => p.position && !prior.has(p.position) &&
        p.owner === b.subject.wallet && Date.parse(p.openedAt) > Date.parse(before.finishedAt) &&
        Date.parse(p.fundedAt) >= Date.parse(p.openedAt) && Date.parse(p.fundedAt) <= Date.parse(after.finishedAt))
        .map(({ position, pool, fundedAt }) => ({ position, pool, fundedAt }));
      if (positions.length) return { positions };
      break;
    }
    case 'meteora.out_of_range':
      if (prev.inRange === true && next.inRange === false && Number.isInteger(next.lowerBin) &&
          Number.isInteger(next.upperBin) && prev.lowerBin === next.lowerBin && prev.upperBin === next.upperBin) {
        return { lowerBin:next.lowerBin, upperBin:next.upperBin };
      }
  }
  return null;
}
