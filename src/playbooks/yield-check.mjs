import { decodeProgramData, decodeUpgradeableProgram, NON_UPGRADEABLE_LOADERS, UPGRADEABLE_LOADER } from '../solana-client.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { compareNumbers, compareValues, ensureKeys, invalid, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { attempt, jupiterReady, readCoinGeckoPrice, readMint, readOnchain, skipped, SLOT_SECONDS } from './sources.mjs';
import { kaminoReserveFor, readKaminoReserve } from '../onchain-readers.mjs';

export const YIELD_CHECK_ID = 'pb.solana.yield_check';
const DAY_SLOTS = Math.round(86_400 / SLOT_SECONDS);

export const YIELD_CHECK_THRESHOLDS = Object.freeze({
  withdrawablePct: { critical: 5, warning: 15 },
  depositShareOfWithdrawablePct: { warning: 25, critical: 100 },
  rewardsSharePct: { warning: 50 },
  totalApyPct: { warning: 30 },
  recentDeployDays: { warning: 7 },
  staleHours: { warning: 6 },
  shareSupplySpreadPct: 0.5,
  assetPriceSpreadPct: 1,
});

// Follows the jlToken's mint authority to the lending program, then reads its upgrade authority.
async function readProgramControl(client, mintAuthority, toolId) {
  const steps = [];
  const meta = (id, address, length) => attempt({ id, provider: 'solana' }, () => client.solana.getAccountMeta(address, { length }, { toolId }));
  if (!client.solana?.getAccountMeta || !mintAuthority) {
    return { control: null, steps: [skipped({ id: 'lend-program', provider: 'solana' }, mintAuthority ? 'not_configured' : 'no_mint_authority')] };
  }
  const authority = await meta('lend-mint-authority', mintAuthority, 0);
  steps.push(authority);
  const programId = authority.data?.exists ? authority.data.owner : null;
  if (!programId) return { control: null, steps };
  const program = await meta('lend-program', programId, 36);
  steps.push(program);
  if (!program.data?.exists || !program.data.executable) return { control: { programId, upgradeable: null }, steps };
  if (NON_UPGRADEABLE_LOADERS.has(program.data.owner)) return { control: { programId, upgradeable: false, upgradeAuthority: null }, steps };
  const decoded = program.data.owner === UPGRADEABLE_LOADER ? decodeUpgradeableProgram(program.data.data) : null;
  if (!decoded) return { control: { programId, upgradeable: null }, steps };
  const programData = await meta('lend-program-data', decoded.programData, 45);
  steps.push(programData);
  const state = programData.data?.exists && programData.data.owner === UPGRADEABLE_LOADER ? decodeProgramData(programData.data.data) : null;
  if (!state) return { control: { programId, upgradeable: null, programData: decoded.programData }, steps };
  return {
    control: {
      programId, programData: decoded.programData,
      upgradeable: state.upgradeAuthority !== null, upgradeAuthority: state.upgradeAuthority,
      lastDeploySlot: state.lastDeploySlot, observedSlot: programData.data.slot,
      lastDeployDaysAgo: round(Math.max(0, programData.data.slot - state.lastDeploySlot) / DAY_SLOTS, 1),
    },
    steps,
  };
}

export async function assessYieldCheck({ assetAddress, depositAmount }, client) {
  const toolId = YIELD_CHECK_ID;
  const lendIdentity = { id: 'jupiter-lend', provider: 'jupiter', toolId: 'jup.lend.earn_tokens' };
  const lend = jupiterReady(client)
    ? await attempt(lendIdentity, () => client.jupiter.getLendTokens({ toolId }))
    : skipped(lendIdentity, 'not_configured');
  const market = lend.data?.tokens.find((token) => token.asset.mint === assetAddress) ?? null;
  if (!market) {
    return {
      status: lend.data ? 'no_data' : 'failed',
      subject: { network: 'solana', protocol: 'Jupiter Lend', assetAddress, depositAmount },
      summary: { market: null, availableAssets: lend.data ? lend.data.tokens.map(({ asset }) => ({ mint: asset.mint, symbol: asset.symbol })) : [] },
      signals: [signal({ id: 'market', core: true, severity: 'unknown', title: lend.data ? 'Jupiter Lend has no Earn market for this asset.' : 'Jupiter Lend could not be read.', sources: ['jupiter-lend'] })],
      checks: [],
      coverage: [lend.coverage],
      caveats: ['Only Jupiter Lend Earn markets are covered.'],
      details: { lend: lend.data },
    };
  }

  const kaminoKnown = kaminoReserveFor(assetAddress);
  const [shares, price, kamino] = await Promise.all([
    readMint(client, market.jlTokenMint, toolId, 'jltoken-mint'),
    readCoinGeckoPrice(client, assetAddress, toolId),
    kaminoKnown
      ? readOnchain(client, { id: 'kamino-reserve', toolId: 'solana.rpc.kamino_reserve' }, () => readKaminoReserve(client, { reserveAddress: kaminoKnown.reserve, tokenAddress: assetAddress }, toolId))
      : Promise.resolve(skipped({ id: 'kamino-reserve', provider: 'solana' }, 'no_known_reserve')),
  ]);
  const { control, steps } = await readProgramControl(client, shares.data?.mintAuthority ?? null, toolId);

  const totalApyPct = market.totalRateBps === null ? null : market.totalRateBps / 100;
  const rewardsApyPct = market.rewardsRateBps === null ? null : market.rewardsRateBps / 100;
  const withdrawable = market.liquidity.withdrawable;
  const withdrawablePct = withdrawable !== null && market.totalAssets ? round((withdrawable / market.totalAssets) * 100) : null;
  const signals = [];

  signals.push(signal({
    id: 'apy', severity: totalApyPct !== null && totalApyPct >= YIELD_CHECK_THRESHOLDS.totalApyPct.warning ? 'warning' : 'info',
    title: totalApyPct === null ? 'The rate is unavailable.'
      : `Deposits earn ${totalApyPct}% a year (${market.supplyRateBps / 100}% lending${rewardsApyPct ? ` + ${rewardsApyPct}% rewards` : ''}).${totalApyPct >= YIELD_CHECK_THRESHOLDS.totalApyPct.warning ? ' That is unusually high.' : ''}`,
    value: totalApyPct, threshold: YIELD_CHECK_THRESHOLDS.totalApyPct, sources: ['jupiter-lend'],
  }));
  if (rewardsApyPct && totalApyPct) {
    const share = round((rewardsApyPct / totalApyPct) * 100);
    signals.push(signal({
      id: 'rewards_share', severity: share >= YIELD_CHECK_THRESHOLDS.rewardsSharePct.warning ? 'warning' : 'info',
      title: `${share}% of the yield comes from rewards, which can end or change.`, value: share, threshold: YIELD_CHECK_THRESHOLDS.rewardsSharePct, sources: ['jupiter-lend'],
    }));
  }
  if (withdrawablePct === null) {
    signals.push(signal({ id: 'withdrawable_now', core: true, severity: 'unknown', title: 'The amount withdrawable right now is unavailable.', sources: ['jupiter-lend'] }));
  } else {
    const { critical, warning } = YIELD_CHECK_THRESHOLDS.withdrawablePct;
    signals.push(signal({
      id: 'withdrawable_now', core: true, severity: withdrawablePct < critical ? 'critical' : withdrawablePct < warning ? 'warning' : 'ok',
      title: `${withdrawablePct}% of deposits (${Math.round(withdrawable)} ${market.asset.symbol ?? 'units'}) can be withdrawn right now. The limit expands over time.`,
      value: withdrawablePct, threshold: { critical, warning }, sources: ['jupiter-lend'],
    }));
  }
  if (depositAmount !== null && withdrawable !== null) {
    const share = withdrawable > 0 ? round((depositAmount / withdrawable) * 100) : Infinity;
    const { warning, critical } = YIELD_CHECK_THRESHOLDS.depositShareOfWithdrawablePct;
    signals.push(signal({
      id: 'deposit_exit', severity: share >= critical ? 'critical' : share >= warning ? 'warning' : 'ok',
      title: share >= critical ? `Your ${depositAmount} deposit is more than can be withdrawn right now.`
        : `Your ${depositAmount} deposit is ${share}% of what can be withdrawn right now.`,
      value: Number.isFinite(share) ? share : null, threshold: { warning, critical }, sources: ['jupiter-lend'],
    }));
  }

  if (control?.upgradeable === false) {
    signals.push(signal({ id: 'program_upgrade', severity: 'ok', title: 'The lending program is immutable.', value: control.programId, sources: ['lend-program'] }));
  } else if (control?.upgradeable) {
    const recent = control.lastDeployDaysAgo < YIELD_CHECK_THRESHOLDS.recentDeployDays.warning;
    signals.push(signal({
      id: 'program_upgrade', severity: recent ? 'warning' : 'info',
      title: `The lending program can be upgraded by ${control.upgradeAuthority}. It was last deployed about ${control.lastDeployDaysAgo} days ago.${recent ? ' The code changed recently.' : ''}`,
      value: { programId: control.programId, upgradeAuthority: control.upgradeAuthority, lastDeployDaysAgo: control.lastDeployDaysAgo },
      threshold: YIELD_CHECK_THRESHOLDS.recentDeployDays, sources: ['lend-program', 'lend-program-data'],
    }));
  } else {
    signals.push(signal({ id: 'program_upgrade', severity: 'unknown', title: 'Who can upgrade the lending program could not be read.', sources: ['jltoken-mint', 'lend-program'] }));
  }

  const updatedHoursAgo = market.liquidity.updatedAt ? round((Date.now() - Date.parse(market.liquidity.updatedAt)) / 3_600_000, 1) : null;
  if (updatedHoursAgo !== null && updatedHoursAgo >= YIELD_CHECK_THRESHOLDS.staleHours.warning) {
    signals.push(signal({ id: 'stale_market_data', severity: 'warning', title: `Jupiter’s market data was last updated ${updatedHoursAgo} hours ago.`, value: updatedHoursAgo, threshold: YIELD_CHECK_THRESHOLDS.staleHours, sources: ['jupiter-lend'] }));
  }

  if (kamino.data) {
    const reserve = kamino.data;
    signals.push(signal({
      id: 'kamino_comparison', severity: 'info',
      title: `For comparison, Kamino Lend’s main market has ${Math.round(reserve.available)} ${market.asset.symbol ?? 'units'} available to withdraw now at ${reserve.utilizationPct}% utilization.`,
      value: { availableNow: round(reserve.available), utilizationPct: reserve.utilizationPct, reserve: reserve.address },
      sources: ['kamino-reserve'],
    }));
  }

  const onChainShares = shares.data ? Number(shares.data.supplyRaw) : null;
  const shareCheck = compareNumbers('jlTokenSupplyRaw', { jupiterLend: market.totalSharesRaw === null ? null : Number(market.totalSharesRaw), solana: onChainShares }, {
    tolerancePct: YIELD_CHECK_THRESHOLDS.shareSupplySpreadPct, note: 'Share supply reported by Jupiter versus the jlToken mint on-chain. Reads are seconds apart.',
  });
  const priceCheck = compareNumbers('assetPriceUsd', {
    jupiterLend: market.asset.priceUsd, coingecko: price.data?.priceUsd ?? null,
    ...(kamino.data && { kaminoOracle: round(kamino.data.marketPriceUsd, 8) }),
  }, {
    tolerancePct: YIELD_CHECK_THRESHOLDS.assetPriceSpreadPct, note: 'The price Jupiter Lend uses for the asset versus CoinGecko and, when available, Kamino’s on-chain oracle price.',
  });
  const decimalsCheck = compareValues('jlTokenDecimals', { jupiterLend: market.shareDecimals, solana: shares.data?.decimals ?? null });
  for (const [id, item] of [['share_supply_mismatch', shareCheck], ['asset_price_mismatch', priceCheck]]) {
    if (item.agree === false) {
      signals.push(signal({ id, severity: 'warning', title: `Sources disagree on ${item.field} by ${item.spreadPct}%.`, value: item.values, threshold: { tolerancePct: item.tolerancePct }, sources: ['jupiter-lend', id === 'share_supply_mismatch' ? 'jltoken-mint' : 'coingecko-price'] }));
    }
  }

  const coverage = [lend, shares, price, ...(kamino.coverage.status === 'skipped' ? [] : [kamino]), ...steps].map(({ coverage: item }) => item);
  const status = coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  return {
    status,
    subject: { network: 'solana', protocol: 'Jupiter Lend', assetAddress, depositAmount },
    summary: {
      market: {
        jlTokenMint: market.jlTokenMint, symbol: market.symbol, asset: market.asset.symbol,
        totalApyPct, supplyApyPct: market.supplyRateBps === null ? null : market.supplyRateBps / 100, rewardsApyPct,
        totalAssets: market.totalAssets === null ? null : round(market.totalAssets), withdrawable: withdrawable === null ? null : round(withdrawable),
        withdrawablePct, sharePrice: market.sharePrice, updatedAt: market.liquidity.updatedAt,
      },
      program: control,
      kamino: kamino.data ? {
        reserve: kamino.data.address, market: kamino.data.market, availableNow: round(kamino.data.available), borrowed: round(kamino.data.borrowed),
        utilizationPct: kamino.data.utilizationPct, oraclePriceUsd: round(kamino.data.marketPriceUsd, 8), oraclePriceUpdatedAt: kamino.data.marketPriceUpdatedAt,
      } : null,
    },
    signals,
    checks: [shareCheck, decimalsCheck, priceCheck],
    coverage,
    caveats: [
      'Covers Jupiter Lend Earn markets. Rates change every block and are not guaranteed.',
      'Withdrawable is the amount Jupiter reports as withdrawable now. Jupiter Lend expands withdrawal limits over time, so larger exits may need to wait.',
      'An upgrade authority can be a single key or a multisig vault. TracePier does not tell them apart.',
      'This does not review audits, oracle setup, or collateral risk in the lending pools.',
      ...(kamino.data ? ['The Kamino comparison is read from the reserve account on-chain. Kamino rates are not computed.'] : []),
    ],
    details: { market, jlTokenMint: shares.data, coingecko: price.data, program: control, kamino: kamino.data },
  };
}

export const YIELD_CHECK = {
  id: YIELD_CHECK_ID,
  kind: 'playbook',
  playbookVersion: 2,
  name: 'Yield Check',
  description: 'Is a Jupiter Lend yield real, and can you get your money out? Reads the Earn market’s rates, rewards share, and the amount withdrawable right now, cross-checks share supply and price against Solana RPC, CoinGecko, and Kamino’s on-chain oracle, compares withdrawable liquidity with Kamino Lend, and reports who can upgrade the lending program.',
  tags: ['playbook', 'solana', 'yield', 'apy', 'lend', 'lending', 'earn', 'jupiter lend', 'deposit', 'withdraw', 'stablecoin', 'usdc', 'kamino', 'is this yield safe'],
  provider: 'tracepier',
  sourceProviders: ['jupiter', 'solana', 'coingecko'],
  requiredSourceProviders: ['jupiter'],
  sourceSelection: true,
  maxProviderCalls: 7,
  endpoint: 'POST /v1/runs',
  required: ['assetAddress'],
  input: {
    assetAddress: 'string (Solana mint of the asset you would deposit, e.g. USDC)',
    depositAmount: 'number of asset units you plan to deposit (optional)',
    format: 'compact (default) or full',
  },
  examples: [{ assetAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', depositAmount: 25000 }],
  inputSchema: {
    type: 'object',
    properties: {
      assetAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      depositAmount: { type: 'number', exclusiveMinimum: 0, maximum: 1e12 },
      format: FORMAT_SCHEMA,
    },
    required: ['assetAddress'], additionalProperties: false,
  },
  composes: ['jup.lend.earn_tokens', 'solana.rpc.mint', 'cg.onchain.token_price', 'solana.rpc.kamino_reserve'],
  providerRequirements: () => ({ mode: 'all', providers: ['jupiter'] }),
  prepare(input) {
    ensureKeys(input, ['assetAddress', 'depositAmount', 'format']);
    const assetAddress = validateTokenAddress(input.assetAddress, 'solana');
    const depositAmount = input.depositAmount ?? null;
    if (depositAmount !== null && (typeof depositAmount !== 'number' || !Number.isFinite(depositAmount) || depositAmount <= 0 || depositAmount > 1e12)) {
      throw invalid('depositAmount must be a positive number.');
    }
    const format = readFormat(input.format);
    return async (client) => playbookResult(YIELD_CHECK, { ...(await assessYieldCheck({ assetAddress, depositAmount }, client)), format });
  },
};
