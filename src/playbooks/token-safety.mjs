import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { compareNumbers, compareValues, coverageStatus, ensureKeys, number, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { readDammV2Pools } from '../onchain-readers.mjs';
import { readOnchain } from './sources.mjs';

export const TOKEN_SAFETY_ID = 'pb.solana.token_safety';
const MINT = 'solana.rpc.mint';
const INFO = 'cg.onchain.token_info';
const POOLS = 'cg.onchain.token_pools';
const PRICE = 'cg.onchain.token_price';
const JUPITER = 'jupiter-token';
const JUPITER_DOCS = 'https://dev.jup.ag/docs/tokens';
const RAYDIUM = 'raydium-pools';
const RAYDIUM_DOCS = 'https://docs.raydium.io/api-reference/api-v3/overview';
const DAMM = 'meteora-damm-v2-pools';
const DAMM_DEX_IDS = new Set(['meteora-damm-v2']);
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const HOUR = 3_600_000;

// Thresholds are explicit and returned with every signal so agents can apply their own policy.
export const TOKEN_SAFETY_THRESHOLDS = Object.freeze({
  top10HolderPct: { warning: 50, critical: 80 },
  developerHoldingPct: { warning: 10, critical: 30 },
  liquidityUsd: { critical: 10_000, warning: 50_000 },
  newMarketHours: 24,
  transferFeeBps: { warning: 1, critical: 1_000 },
  // Raydium LP lock: TVL-weighted share of Raydium pool liquidity that is burned or locked.
  // Unlocked LP is normal for established tokens with many market makers, so it is only a
  // warning while the token's market is young.
  lpLockedPct: { warning: 50 },
  lpLockYoungMarketDays: 30,
  lpLockMinPoolUsd: 1_000,
});

export function flag(value) {
  if (value === true || value === 'yes' || value === 'true') return true;
  if (value === false || value === 'no' || value === 'false') return false;
  return null;
}

export function authoritySignal(kind, mint, reported) {
  const field = `${kind}Authority`;
  const label = kind === 'mint' ? 'Mint authority' : 'Freeze authority';
  const consequence = kind === 'mint' ? 'supply can be increased' : 'token accounts can be frozen, which can block selling';
  if (mint) {
    const active = mint[field] !== null;
    return signal({
      id: `${kind}_authority`, core: true,
      severity: active ? 'critical' : 'ok',
      title: active ? `${label} is active on-chain: ${consequence}.` : `${label} is revoked on-chain.`,
      value: active ? mint[field] : null,
      sources: [MINT],
    });
  }
  const fallback = flag(reported);
  if (fallback !== null) {
    return signal({
      id: `${kind}_authority`, core: true,
      severity: fallback ? 'critical' : 'ok',
      title: `${label} is ${fallback ? 'active' : 'revoked'} according to CoinGecko. The on-chain read was unavailable.`,
      value: fallback, sources: [INFO],
    });
  }
  return signal({ id: `${kind}_authority`, core: true, severity: 'unknown', title: `${label} could not be read from either source.`, sources: [MINT, INFO] });
}

export function gradedSignal({ id, value, thresholds, unit, label, sources, higherIsWorse = true }) {
  if (value === null) return signal({ id, severity: 'unknown', title: `${label} is unavailable.`, sources });
  const breach = (limit) => (higherIsWorse ? value >= limit : value < limit);
  const severity = breach(thresholds.critical) ? 'critical' : breach(thresholds.warning) ? 'warning' : 'ok';
  return signal({ id, severity, title: `${label}: ${value}${unit}.`, value, threshold: thresholds, sources });
}

async function readJupiterToken(tokenAddress, client) {
  const identity = { id: JUPITER, provider: 'jupiter', docsUrl: JUPITER_DOCS };
  if (!client.jupiter || client.jupiter.configured === false) return { data: null, coverage: { ...identity, status: 'skipped', reason: 'not_configured' } };
  try {
    const { data, meta } = await client.jupiter.getToken(tokenAddress, { toolId: TOKEN_SAFETY_ID });
    return { data, coverage: { ...identity, requestId: meta?.requestId, fetchedAt: meta?.fetchedAt, status: 'success' } };
  } catch (error) {
    const missing = error instanceof AppError && error.code === 'JUPITER_TOKEN_NOT_FOUND';
    return {
      data: null,
      coverage: { ...identity, requestId: error?.details?.requestId, fetchedAt: error?.details?.fetchedAt, status: missing ? 'unavailable' : 'failed', error: error instanceof AppError ? error.code : 'UPSTREAM_ERROR' },
    };
  }
}

async function readRaydiumPools(tokenAddress, client) {
  const identity = { id: RAYDIUM, provider: 'raydium', toolId: 'raydium.pools_by_mint', docsUrl: RAYDIUM_DOCS };
  if (!client.raydium || client.raydium.configured === false) return { data: null, coverage: { ...identity, status: 'skipped', reason: 'not_configured' } };
  try {
    const { data, meta } = await client.raydium.getPoolsByMint(tokenAddress, { pageSize: 10 }, { toolId: TOKEN_SAFETY_ID });
    return { data, coverage: { ...identity, requestId: meta?.requestId, fetchedAt: meta?.fetchedAt, status: 'success' } };
  } catch (error) {
    return {
      data: null,
      coverage: { ...identity, requestId: error?.details?.requestId, fetchedAt: error?.details?.fetchedAt, status: 'failed', error: error instanceof AppError ? error.code : 'UPSTREAM_ERROR' },
    };
  }
}

// LP lock across Raydium pools, weighted by TVL. Pools below the minimum TVL are ignored.
export function raydiumLpLock(raydium) {
  if (!raydium) return null;
  const pools = raydium.pools.filter((pool) => pool.tvlUsd !== null && pool.tvlUsd >= TOKEN_SAFETY_THRESHOLDS.lpLockMinPoolUsd && pool.burnPercent !== null);
  const tvl = pools.reduce((total, pool) => total + pool.tvlUsd, 0);
  if (!pools.length || tvl <= 0) return { poolsChecked: 0, tvlUsd: 0, lockedPct: null, pools: [] };
  const locked = pools.reduce((total, pool) => total + pool.tvlUsd * pool.burnPercent, 0) / tvl;
  return {
    poolsChecked: pools.length, tvlUsd: round(tvl), lockedPct: round(locked),
    pools: pools.map(({ address, program, tvlUsd, burnPercent, mintA, mintB }) => ({ address, program, tvlUsd: round(tvlUsd), burnPercent, pair: `${mintA.symbol ?? '?'}/${mintB.symbol ?? '?'}` })),
  };
}

// Meteora DAMM v2 pools from CoinGecko's top pools, read on-chain for their permanent lock share.
async function readDammLocks(topPools, client) {
  const candidates = topPools.filter((pool) => DAMM_DEX_IDS.has(pool.dexId) && typeof pool.address === 'string'
    && number(pool.liquidityUsd) !== null && pool.liquidityUsd >= TOKEN_SAFETY_THRESHOLDS.lpLockMinPoolUsd);
  if (!candidates.length) return { data: null, coverage: null };
  const source = await readOnchain(client, { id: DAMM, toolId: 'solana.rpc.meteora_damm_v2_pools' },
    () => readDammV2Pools(client, candidates.map(({ address }) => address), TOKEN_SAFETY_ID));
  if (!source.data) return source;
  const byAddress = new Map(candidates.map((pool) => [pool.address, pool]));
  const pools = source.data.pools.filter((pool) => !pool.error && pool.permanentLockPct !== null)
    .map((pool) => ({ address: pool.address, tvlUsd: round(byAddress.get(pool.address).liquidityUsd), lockedPct: pool.permanentLockPct, venue: 'Meteora DAMM v2' }));
  return { ...source, data: pools };
}

// LP lock across Raydium (burned or Burn & Earn) and Meteora DAMM v2 (permanent lock), weighted by TVL.
export function combinedLpLock(raydiumLock, dammPools, observedLiquidityUsd) {
  const pools = [
    ...(raydiumLock?.pools ?? []).map((pool) => ({ address: pool.address, tvlUsd: pool.tvlUsd, lockedPct: pool.burnPercent, venue: 'Raydium' })),
    ...(dammPools ?? []),
  ];
  if (!raydiumLock && !dammPools) return null;
  const tvl = pools.reduce((total, pool) => total + pool.tvlUsd, 0);
  if (!pools.length || tvl <= 0) return { poolsChecked: 0, measuredTvlUsd: 0, lockedPct: null, coveragePct: null, venues: [], pools: [] };
  const locked = pools.reduce((total, pool) => total + pool.tvlUsd * pool.lockedPct, 0) / tvl;
  const observed = Math.max(observedLiquidityUsd ?? 0, tvl);
  return {
    poolsChecked: pools.length, measuredTvlUsd: round(tvl), lockedPct: round(locked),
    coveragePct: round(Math.min(100, (tvl / observed) * 100)),
    venues: [...new Set(pools.map(({ venue }) => venue))],
    raydiumTvlUsd: raydiumLock?.tvlUsd ?? 0,
    dammV2TvlUsd: round((dammPools ?? []).reduce((total, pool) => total + pool.tvlUsd, 0)),
    pools,
  };
}

function lpLockSignal(lock, coverages, oldestPoolAgeHours) {
  const attempted = coverages.filter((item) => item && item.status !== 'skipped');
  if (!attempted.length) return [];
  const sources = attempted.map(({ id }) => id);
  if (!lock) return [signal({ id: 'lp_lock', severity: 'unknown', title: 'LP lock status could not be read.', sources })];
  if (!lock.poolsChecked) {
    return [signal({ id: 'lp_lock', severity: 'info', title: 'No Raydium or Meteora DAMM v2 pool with meaningful liquidity was found, so LP lock was not checked. Other venues are not covered.', sources })];
  }
  const young = oldestPoolAgeHours !== null && oldestPoolAgeHours < TOKEN_SAFETY_THRESHOLDS.lpLockYoungMarketDays * 24;
  const unlocked = lock.lockedPct < TOKEN_SAFETY_THRESHOLDS.lpLockedPct.warning;
  const where = lock.venues.join(' and ');
  const covered = lock.coveragePct !== null && lock.coveragePct < 100 ? ` Those pools hold ${lock.coveragePct}% of the observed liquidity.` : '';
  return [signal({
    id: 'lp_lock',
    severity: unlocked ? (young ? 'warning' : 'info') : 'ok',
    title: unlocked
      ? `${lock.lockedPct}% of ${where} pool liquidity is burned or locked, so most of it can be withdrawn${young ? ' while the market is young' : '. That is common for established tokens with many market makers'}.${covered}`
      : `${lock.lockedPct}% of ${where} pool liquidity is burned or locked across ${lock.poolsChecked} pool${lock.poolsChecked === 1 ? '' : 's'}.${covered}`,
    value: lock.lockedPct,
    threshold: { warning: TOKEN_SAFETY_THRESHOLDS.lpLockedPct.warning, appliesWhenMarketYoungerThanDays: TOKEN_SAFETY_THRESHOLDS.lpLockYoungMarketDays },
    sources,
  })];
}

export function extensionSignals(mint) {
  const signals = [];
  for (const extension of mint?.extensions ?? []) {
    const add = (severity, title, value = null, threshold = null) => signals.push(signal({ id: `ext_${extension.type}`, severity, title, value, threshold, sources: [MINT] }));
    switch (extension.type) {
      case 'permanentDelegate':
        if (extension.delegate) add('critical', 'A permanent delegate can transfer or burn tokens from any holder.', extension.delegate);
        break;
      case 'nonTransferable':
        add('critical', 'The token is non-transferable, so holders cannot sell it.');
        break;
      case 'defaultAccountState':
        if (extension.accountState === 'frozen') add('critical', 'New token accounts start frozen. Holders need the issuer to thaw them before moving tokens.', extension.accountState);
        break;
      case 'pausableConfig':
        add(extension.paused ? 'critical' : 'warning', extension.paused ? 'Transfers are paused by the issuer.' : 'The issuer can pause all transfers.', extension.paused);
        break;
      case 'transferHook':
        if (extension.programId) add('warning', 'Every transfer runs a custom program, which can block or charge transfers.', extension.programId);
        break;
      case 'transferFeeConfig': {
        const fee = extension.feeBps;
        const { warning, critical } = TOKEN_SAFETY_THRESHOLDS.transferFeeBps;
        if (fee !== null && fee >= warning) add(fee >= critical ? 'critical' : 'warning', `Each transfer pays a ${fee / 100}% fee.`, fee, { warning, critical });
        else if (extension.authority) add('info', 'A transfer fee authority exists. The fee is currently zero but can be raised.', extension.authority);
        break;
      }
      case 'mintCloseAuthority':
        if (extension.closeAuthority) add('info', 'A mint close authority exists.', extension.closeAuthority);
        break;
      default:
        break;
    }
  }
  return signals;
}

export function jupiterSignals(jupiter, mint) {
  if (!jupiter) return [];
  const signals = [];
  if (jupiter.audit.isSus) signals.push(signal({ id: 'jupiter_suspicious', severity: 'critical', title: 'Jupiter flags this token as suspicious.', value: true, sources: [JUPITER] }));
  if (jupiter.isVerified !== null) {
    signals.push(signal({ id: 'jupiter_verified', severity: 'info', title: jupiter.isVerified ? 'Jupiter lists this token as verified.' : 'Jupiter does not list this token as verified.', value: jupiter.isVerified, sources: [JUPITER] }));
  }
  if (jupiter.organicScoreLabel) {
    const severity = jupiter.organicScoreLabel === 'low' ? 'warning' : jupiter.organicScoreLabel === 'medium' ? 'info' : 'ok';
    signals.push(signal({ id: 'organic_activity', severity, title: `Jupiter rates organic trading activity ${jupiter.organicScoreLabel} (${Math.round(jupiter.organicScore ?? 0)}/100).`, value: jupiter.organicScore, sources: [JUPITER] }));
  }
  for (const kind of ['mint', 'freeze']) {
    const disabled = jupiter.audit[`${kind}AuthorityDisabled`];
    if (mint && disabled !== null && disabled !== (mint[`${kind}Authority`] === null)) {
      signals.push(signal({ id: `${kind}Authority_jupiter_disagrees`, severity: 'warning', title: `Jupiter and Solana RPC disagree on ${kind} authority. The on-chain value is used.`, value: { solanaRevoked: mint[`${kind}Authority`] === null, jupiterDisabled: disabled }, sources: [MINT, JUPITER] }));
    }
  }
  return signals;
}

export async function assessTokenSafety(tokenAddress, client) {
  const { runSolanaTokenProfile } = await import('../workflows/solana-token-profile.mjs');
  const [profile, jupiterSource, raydiumSource] = await Promise.all([
    runSolanaTokenProfile({ tokenAddress }, client),
    readJupiterToken(tokenAddress, client),
    readRaydiumPools(tokenAddress, client),
  ]);
  const jupiter = jupiterSource.data;
  const { mint, securitySignals: reported, holders, topPools = [], token, market, crossChecks = [] } = profile;
  const coverage = [
    ...profile.coverage.map((item) => ({ id: item.toolId, ...item })),
    ...[jupiterSource.coverage, raydiumSource.coverage].filter(({ status }) => status !== 'skipped'),
  ];
  const sourceOk = (id) => coverage.find((item) => item.id === id)?.status === 'success';
  // CoinGecko answered, but with no pools: that is evidence of zero liquidity, not missing data.
  const poolsAnsweredEmpty = coverage.find((item) => item.id === POOLS)?.error === 'COINGECKO_NO_DATA';
  const now = Date.now();
  const signals = [
    authoritySignal('mint', mint, reported?.mintAuthority),
    authoritySignal('freeze', mint, reported?.freezeAuthority),
  ];

  for (const check of crossChecks.filter(({ status }) => status === 'disagree')) {
    signals.push(signal({
      id: `${check.field}_sources_disagree`, severity: 'warning',
      title: `Solana RPC and CoinGecko disagree on ${check.field}. The on-chain value is used.`,
      value: { solana: check.solana, coingecko: check.coingecko }, sources: [MINT, INFO],
    }));
  }

  if (mint?.program === TOKEN_2022) {
    signals.push(signal({
      id: 'token_2022', severity: 'info',
      title: `Token-2022 mint with ${mint.extensions?.length ?? 0} extension${mint.extensions?.length === 1 ? '' : 's'}, inspected below.`,
      value: (mint.extensions ?? []).map(({ type }) => type), sources: [MINT],
    }));
    signals.push(...extensionSignals(mint));
  }
  signals.push(...jupiterSignals(jupiter, mint));

  const honeypot = flag(reported?.honeypot);
  signals.push(honeypot === null
    ? signal({ id: 'honeypot', severity: 'unknown', title: 'Honeypot status is unavailable. Missing data is not a clean result.', sources: [INFO] })
    : signal({ id: 'honeypot', severity: honeypot ? 'critical' : 'ok', title: honeypot ? 'CoinGecko flags this token as a honeypot.' : 'CoinGecko does not flag this token as a honeypot.', value: honeypot, sources: [INFO] }));

  const top10Pct = number(holders?.concentration?.top10Pct);
  signals.push(gradedSignal({
    id: 'top10_holder_concentration', value: top10Pct, thresholds: TOKEN_SAFETY_THRESHOLDS.top10HolderPct, unit: '%',
    label: 'Top 10 holders hold this share of reported supply (pool vaults and exchanges included)', sources: [INFO],
  }));
  const developerPct = number(reported?.developerHoldingPct);
  if (developerPct !== null) {
    signals.push(gradedSignal({
      id: 'developer_holding', value: developerPct, thresholds: TOKEN_SAFETY_THRESHOLDS.developerHoldingPct, unit: '%',
      label: 'Developer-reported holding', sources: [INFO],
    }));
  }

  const pools = topPools.filter((pool) => number(pool.liquidityUsd) !== null);
  const coinGeckoLiquidity = pools.length ? round(pools.reduce((total, pool) => total + pool.liquidityUsd, 0)) : null;
  const jupiterLiquidity = jupiter?.liquidityUsd ?? null;
  const liquidityUsd = coinGeckoLiquidity ?? (jupiterLiquidity === null ? null : round(jupiterLiquidity));
  if (coinGeckoLiquidity === null && jupiterLiquidity !== null) {
    signals.push(gradedSignal({
      id: 'liquidity', value: round(jupiterLiquidity), thresholds: TOKEN_SAFETY_THRESHOLDS.liquidityUsd, unit: ' USD',
      label: 'Liquidity reported by Jupiter', sources: [JUPITER], higherIsWorse: false,
    }));
  } else if ((sourceOk(POOLS) || poolsAnsweredEmpty) && !pools.length) {
    signals.push(signal({ id: 'liquidity', severity: 'critical', title: 'No DEX pool with reported liquidity was found.', value: 0, sources: [POOLS] }));
  } else {
    signals.push(gradedSignal({
      id: 'liquidity', value: liquidityUsd, thresholds: TOKEN_SAFETY_THRESHOLDS.liquidityUsd, unit: ' USD',
      label: 'Liquidity across the top pools', sources: [POOLS], higherIsWorse: false,
    }));
  }
  const created = [...pools.map((pool) => Date.parse(pool.createdAt)), Date.parse(jupiter?.firstPoolCreatedAt)].filter(Number.isFinite);
  const oldestPoolAgeHours = created.length ? round((now - Math.min(...created)) / HOUR) : null;
  if (oldestPoolAgeHours !== null && oldestPoolAgeHours < TOKEN_SAFETY_THRESHOLDS.newMarketHours) {
    signals.push(signal({
      id: 'new_market', severity: 'warning', title: `The oldest observed pool is ${oldestPoolAgeHours} hours old.`,
      value: oldestPoolAgeHours, threshold: { warning: TOKEN_SAFETY_THRESHOLDS.newMarketHours }, sources: [POOLS],
    }));
  }

  if (token?.geckoTerminalVerified !== null && token?.geckoTerminalVerified !== undefined) {
    signals.push(signal({
      id: 'geckoterminal_verified', severity: 'info',
      title: token.geckoTerminalVerified ? 'GeckoTerminal marks this token as verified.' : 'GeckoTerminal does not mark this token as verified.',
      value: token.geckoTerminalVerified, sources: [INFO],
    }));
  }

  const dammSource = await readDammLocks(topPools, client);
  if (dammSource.coverage && dammSource.coverage.status !== 'skipped') coverage.push(dammSource.coverage);
  const raydiumLock = raydiumLpLock(raydiumSource.data);
  const lpLock = combinedLpLock(raydiumLock, dammSource.data, liquidityUsd);
  signals.push(...lpLockSignal(lpLock, [raydiumSource.coverage, dammSource.coverage], oldestPoolAgeHours));

  const authorityState = (active) => (active === null || active === undefined ? null : active ? 'active' : 'revoked');
  const reportedState = (value) => authorityState(flag(value));
  const jupiterState = (disabled) => (disabled === null || disabled === undefined ? null : disabled ? 'revoked' : 'active');
  const checks = [
    ...['mint', 'freeze'].map((kind) => compareValues(`${kind}Authority`, {
      solana: mint ? authorityState(mint[`${kind}Authority`] !== null) : null,
      coingecko: reportedState(reported?.[`${kind}Authority`]),
      jupiter: jupiter ? jupiterState(jupiter.audit[`${kind}AuthorityDisabled`]) : null,
    }, { note: 'On-chain RPC decides when sources disagree.' })),
    compareNumbers('liquidityUsd', { coingecko: coinGeckoLiquidity, jupiter: jupiterLiquidity === null ? null : round(jupiterLiquidity) }, {
      tolerancePct: 50, note: 'CoinGecko sums its top pools; Jupiter counts the pools it routes through. Large spreads are common.',
    }),
    compareNumbers('top10HolderPct', { coingecko: top10Pct, jupiter: jupiter?.audit.topHoldersPct ?? null }, {
      tolerancePct: 25, note: 'Both include pool vaults and exchanges. Definitions differ slightly between providers.',
    }),
  ];

  const deepest = [...pools].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0] ?? null;
  const status = coverageStatus(coverage, { coreIds: [MINT, INFO] });
  return {
    status,
    subject: { network: 'solana', tokenAddress: profile.tokenAddress },
    summary: {
      token: {
        name: token?.name ?? null, symbol: token?.symbol ?? null,
        decimals: mint?.decimals ?? token?.decimals ?? null, program: mint?.program ?? null,
        supplyRaw: mint?.supplyRaw ?? null, finalizedSlot: mint?.slot ?? null,
      },
      authorities: {
        mint: mint ? (mint.mintAuthority === null ? 'revoked' : 'active') : null,
        freeze: mint ? (mint.freezeAuthority === null ? 'revoked' : 'active') : null,
      },
      holders: { count: number(holders?.count), top10Pct, developerPct },
      liquidity: {
        totalUsd: liquidityUsd, poolsObserved: pools.length, oldestPoolAgeHours,
        deepestPool: deepest ? { address: deepest.address, dex: deepest.dex, liquidityUsd: deepest.liquidityUsd } : null,
      },
      market: { priceUsd: market?.priceUsd ?? null, marketCapUsd: market?.marketCapUsd ?? null, volume24hUsd: market?.volume24hUsd ?? null },
      geckoTerminal: { score: token?.geckoTerminalScore ?? null, verified: token?.geckoTerminalVerified ?? null },
      jupiter: jupiter ? {
        verified: jupiter.isVerified, organicScore: jupiter.organicScore === null ? null : round(jupiter.organicScore),
        organicScoreLabel: jupiter.organicScoreLabel, suspicious: jupiter.audit.isSus, holderCount: jupiter.holderCount,
        topHoldersPct: jupiter.audit.topHoldersPct === null ? null : round(jupiter.audit.topHoldersPct), liquidityUsd: jupiterLiquidity === null ? null : round(jupiterLiquidity),
        firstPoolCreatedAt: jupiter.firstPoolCreatedAt, tags: jupiter.tags,
      } : null,
      extensions: (mint?.extensions ?? []).map(({ type }) => type),
      lpLock: lpLock ? {
        source: lpLock.venues.join(' + ') || 'Raydium', venues: lpLock.venues, poolsChecked: lpLock.poolsChecked, lockedPct: lpLock.lockedPct,
        raydiumTvlUsd: lpLock.raydiumTvlUsd ?? 0, dammV2TvlUsd: lpLock.dammV2TvlUsd ?? 0, measuredTvlUsd: lpLock.measuredTvlUsd, coveragePct: lpLock.coveragePct,
      } : null,
    },
    signals,
    checks,
    coverage,
    caveats: [
      'Authorities come from finalized Solana RPC. Holder, honeypot, and pool data are CoinGecko observations.',
      'Holder concentration includes pool vaults, exchanges, and locked supply.',
      'LP lock covers Raydium pools (Burn & Earn and burned LP) and Meteora DAMM v2 permanent locks read on-chain. Orca, Meteora DLMM, vesting, and third-party lockers are not checked.',
      ...(jupiter ? ['Jupiter verification, Organic Score, and the suspicious flag are Jupiter assessments.'] : []),
    ],
    details: { mint, token, holders, securitySignals: reported, topPools, market, crossChecks, jupiter, raydium: raydiumSource.data, dammV2: dammSource.data, lpLock },
  };
}

export const TOKEN_SAFETY = {
  id: TOKEN_SAFETY_ID,
  kind: 'playbook',
  playbookVersion: 3,
  name: 'Token Safety Check',
  description: 'One call for a Solana token risk picture: on-chain mint and freeze authority, Token-2022 traps, honeypot flag, holder and developer concentration, pool liquidity and age, LP locks on Raydium and Meteora DAMM v2, and Jupiter verification and Organic Score when available, with source cross-checks. Returns graded signals and a riskLevel instead of raw provider data.',
  tags: ['playbook', 'solana', 'token', 'safety', 'rug', 'rug check', 'risk', 'security', 'honeypot', 'authority', 'holders', 'liquidity', 'lp lock', 'burned', 'meteora', 'is this token safe'],
  provider: 'cryptonode',
  sourceProviders: ['solana', 'coingecko', 'jupiter', 'raydium'],
  requiredSourceProviders: ['solana', 'coingecko'],
  sourceSelection: true,
  maxProviderCalls: 7,
  endpoint: 'POST /v1/runs',
  required: ['tokenAddress'],
  input: { tokenAddress: 'string (Solana mint)', format: 'compact (default) or full' },
  examples: [{ tokenAddress: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' }],
  inputSchema: {
    type: 'object',
    properties: { tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' }, format: FORMAT_SCHEMA },
    required: ['tokenAddress'], additionalProperties: false,
  },
  composes: [MINT, INFO, POOLS, PRICE, 'jupiter.tokens.v2', 'raydium.pools_by_mint', 'solana.rpc.meteora_damm_v2_pools'],
  providerRequirements: () => ({ mode: 'all', providers: ['solana', 'coingecko'] }),
  prepare(input) {
    ensureKeys(input, ['tokenAddress', 'format']);
    const tokenAddress = validateTokenAddress(input.tokenAddress, 'solana');
    const format = readFormat(input.format);
    return async (client) => playbookResult(TOKEN_SAFETY, { ...(await assessTokenSafety(tokenAddress, client)), format });
  },
};
