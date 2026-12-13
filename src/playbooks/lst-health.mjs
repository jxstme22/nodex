import { validateTokenAddress } from '../validation.mjs';
import { readStakePool, stakePoolFor } from '../onchain-readers.mjs';
import { KNOWN_STAKE_POOLS, WSOL } from '../solana-programs.mjs';
import { compareNumbers, ensureKeys, invalid, playbookResult, readFormat, round, signal, FORMAT_SCHEMA } from './contract.mjs';
import { bps, fromRaw, readEpoch, readJupiterPrices, readMint, readOnchain, readQuote, skipped, toRaw } from './sources.mjs';

export const LST_HEALTH_ID = 'pb.solana.lst_health';
const SIZE = { min: 0.1, max: 100_000, default: 100 };
const POOL = 'stake-pool';

export const LST_HEALTH_THRESHOLDS = Object.freeze({
  marketDiscountBps: { warning: 50, critical: 200 },
  exitDiscountBps: { warning: 50, critical: 200 },
  epochsBehind: { warning: 1, critical: 2 },
  epochFeePct: { warning: 10 },
  rateSpreadPct: 0.5,
  supplySpreadPct: 0.05,
});

function discountSignal(id, discount, thresholds, title, sources, extra = {}) {
  if (discount === null) return signal({ id, severity: 'unknown', title, sources, ...extra });
  const size = Math.abs(discount);
  return signal({ id, severity: size >= thresholds.critical ? 'critical' : size >= thresholds.warning ? 'warning' : 'ok', title, value: discount, threshold: thresholds, sources, ...extra });
}

export async function assessLst({ tokenAddress, poolAddress, sizeSol }, client) {
  const toolId = LST_HEALTH_ID;
  const [pool, epoch, mint, prices] = await Promise.all([
    readOnchain(client, { id: POOL, toolId: 'solana.rpc.stake_pool' }, () => readStakePool(client, { poolAddress, tokenAddress }, toolId)),
    readEpoch(client, toolId),
    readMint(client, tokenAddress, toolId),
    readJupiterPrices(client, [tokenAddress, WSOL], toolId),
  ]);
  const rate = pool.data?.solPerToken ?? null;
  const lstPrice = prices.data?.get(tokenAddress);
  const solPrice = prices.data?.get(WSOL);
  const marketRate = lstPrice?.priced && solPrice?.priced && solPrice.usdPrice > 0 ? lstPrice.usdPrice / solPrice.usdPrice : null;
  const decimals = mint.data?.decimals ?? 9;
  const tokens = rate ? sizeSol / rate : null;
  const raw = tokens === null ? null : toRaw(tokens, decimals);
  const quote = raw
    ? await readQuote(client, { inputMint: tokenAddress, outputMint: WSOL, amount: raw, slippageBps: 50 }, toolId, 'jupiter-exit')
    : skipped({ id: 'jupiter-exit', provider: 'jupiter' }, 'rate_unknown');
  const exitRate = quote.data && tokens ? fromRaw(quote.data.outAmount, 9) / tokens : null;

  const signals = [];
  signals.push(discountSignal('market_vs_pool', marketRate !== null && rate ? bps(marketRate, rate) : null, LST_HEALTH_THRESHOLDS.marketDiscountBps,
    marketRate !== null && rate
      ? `Jupiter prices it at ${round(marketRate, 6)} SOL against ${round(rate, 6)} SOL of stake behind each token (${bps(marketRate, rate)} bps).`
      : 'The market price could not be compared with the stake behind each token.',
    [POOL, 'jupiter-price'], { core: true }));
  if (quote.coverage.status === 'unavailable') {
    signals.push(signal({ id: 'exit_rate', severity: 'critical', title: `Jupiter found no route to swap ${sizeSol} SOL worth back to SOL.`, value: sizeSol, sources: ['jupiter-exit'] }));
  } else {
    signals.push(discountSignal('exit_rate', exitRate !== null && rate ? bps(exitRate, rate) : null, LST_HEALTH_THRESHOLDS.exitDiscountBps,
      exitRate !== null && rate
        ? `Swapping about ${sizeSol} SOL worth back to SOL returns ${round(exitRate, 6)} SOL per token (${bps(exitRate, rate)} bps from the stake value).`
        : 'The swap-back rate could not be measured.',
      ['jupiter-exit', POOL]));
  }
  const behind = pool.data?.lastUpdateEpoch !== null && pool.data?.lastUpdateEpoch !== undefined && epoch.data ? epoch.data.epoch - pool.data.lastUpdateEpoch : null;
  if (behind !== null) {
    const { warning, critical } = LST_HEALTH_THRESHOLDS.epochsBehind;
    signals.push(signal({
      id: 'pool_update', severity: behind >= critical ? 'critical' : behind >= warning ? 'warning' : 'ok',
      title: behind <= 0 ? `The pool was updated this epoch (${epoch.data.epoch}).` : `The pool was last updated ${behind} epoch${behind === 1 ? '' : 's'} ago. Deposits and withdrawals wait for the update.`,
      value: behind, threshold: { warning, critical }, sources: [POOL, 'solana.rpc.epoch'],
    }));
  }
  if (pool.data) {
    signals.push(signal({
      id: 'epoch_fee', severity: pool.data.epochFeePct >= LST_HEALTH_THRESHOLDS.epochFeePct.warning ? 'warning' : 'info',
      title: `The pool keeps ${pool.data.epochFeePct}% of staking rewards each epoch.`, value: pool.data.epochFeePct, threshold: LST_HEALTH_THRESHOLDS.epochFeePct, sources: [POOL],
    }));
    signals.push(signal({ id: 'pool_authorities', severity: 'info', title: 'The pool manager sets fees and the staker chooses validators.', value: { manager: pool.data.manager, staker: pool.data.staker }, sources: [POOL] }));
  }
  // The mint read is finalized and the pool read confirmed, so deposits in between move supply slightly.
  const supplyCheck = compareNumbers('tokenSupply', {
    stakePool: pool.data ? fromRaw(pool.data.poolTokenSupply, decimals) : null,
    mint: mint.data ? fromRaw(mint.data.supplyRaw, mint.data.decimals) : null,
  }, { tolerancePct: LST_HEALTH_THRESHOLDS.supplySpreadPct, note: 'The token supply the stake pool records versus the mint account.' });
  if (supplyCheck.agree === false) {
    signals.push(signal({ id: 'supply_mismatch', severity: 'warning', title: 'The stake pool and the mint report different token supplies, so the stake value per token may be off.', value: supplyCheck.values, sources: [POOL, 'solana.rpc.mint'] }));
  }
  const rateCheck = compareNumbers('solPerToken', { stakePool: rate, jupiterPrice: marketRate === null ? null : round(marketRate, 9), jupiterExit: exitRate === null ? null : round(exitRate, 9) }, {
    tolerancePct: LST_HEALTH_THRESHOLDS.rateSpreadPct, note: 'Stake behind each token versus market price and swap-back rate.',
  });

  const coverage = [pool, epoch, mint, prices, quote].map(({ coverage: item }) => item);
  const status = !pool.data && marketRate === null ? 'failed' : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  return {
    status,
    subject: { network: 'solana', tokenAddress, poolAddress, sizeSol },
    summary: {
      symbol: KNOWN_STAKE_POOLS[tokenAddress]?.symbol ?? null,
      stakePool: pool.data ? {
        program: pool.data.program, solPerToken: rate, totalStakedSol: fromRaw(pool.data.totalLamports, 9), tokenSupply: fromRaw(pool.data.poolTokenSupply, decimals),
        epochFeePct: pool.data.epochFeePct, lastUpdateEpoch: pool.data.lastUpdateEpoch, manager: pool.data.manager, staker: pool.data.staker,
      } : null,
      currentEpoch: epoch.data?.epoch ?? null,
      market: { solPerToken: marketRate === null ? null : round(marketRate, 9), lstPriceUsd: lstPrice?.priced ? lstPrice.usdPrice : null, solPriceUsd: solPrice?.priced ? solPrice.usdPrice : null },
      exit: { sizeSol, solPerToken: exitRate === null ? null : round(exitRate, 9), route: quote.data?.route.map(({ label }) => label) ?? null },
    },
    signals,
    checks: [rateCheck, supplyCheck],
    coverage,
    caveats: [
      'Stake value per token is total pool lamports over token supply as recorded on-chain at the last pool update.',
      'Withdrawing through the stake pool returns stake accounts or SOL after fees. Exit here means swapping on Jupiter.',
    ],
    details: { stakePool: pool.data, epoch: epoch.data, mint: mint.data, jupiter: prices.data ? Object.fromEntries(prices.data) : null, quote: quote.data },
  };
}

export const LST_HEALTH = {
  id: LST_HEALTH_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Liquid Staking Health',
  description: 'Is a Solana liquid staking token worth what it should be, and can you swap out? Reads the stake pool on-chain for the SOL behind each token, compares it with Jupiter’s market price and a live swap back to SOL, checks the pool was updated this epoch, and cross-checks the pool’s token supply against the mint. Covers JitoSOL, bSOL, jupSOL, or any SPL or Sanctum stake pool.',
  tags: ['playbook', 'solana', 'liquid staking', 'lst', 'jitosol', 'jito', 'bsol', 'jupsol', 'sanctum', 'stake pool', 'depeg', 'discount', 'exit', 'is this lst safe'],
  provider: 'tracepier',
  sourceProviders: ['solana', 'jupiter'],
  requiredSourceProviders: ['solana'],
  sourceSelection: true,
  maxProviderCalls: 5,
  endpoint: 'POST /v1/runs',
  required: ['tokenAddress'],
  input: {
    tokenAddress: `string (LST mint; built in: ${Object.entries(KNOWN_STAKE_POOLS).map(([, { symbol }]) => symbol).join(', ')})`,
    poolAddress: 'stake pool account, required for LSTs not built in',
    sizeSol: `swap-back size in SOL, ${SIZE.min}–${SIZE.max} (default ${SIZE.default})`,
    format: 'compact (default) or full',
  },
  examples: [{ tokenAddress: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn' }],
  inputSchema: {
    type: 'object',
    properties: {
      tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      poolAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      sizeSol: { type: 'number', minimum: SIZE.min, maximum: SIZE.max, default: SIZE.default },
      format: FORMAT_SCHEMA,
    },
    required: ['tokenAddress'], additionalProperties: false,
  },
  composes: ['solana.rpc.stake_pool', 'solana.rpc.mint', 'jup.price', 'cn.solana.jupiter_quote_check'],
  providerRequirements: () => ({ mode: 'all', providers: ['solana'] }),
  prepare(input) {
    ensureKeys(input, ['tokenAddress', 'poolAddress', 'sizeSol', 'format']);
    const tokenAddress = validateTokenAddress(input.tokenAddress, 'solana');
    const known = stakePoolFor(tokenAddress);
    const poolAddress = input.poolAddress === undefined ? known?.pool : validateTokenAddress(input.poolAddress, 'solana');
    if (!poolAddress) throw invalid('Pass poolAddress: TracePier does not have a built-in stake pool for this token.');
    const sizeSol = input.sizeSol ?? SIZE.default;
    if (typeof sizeSol !== 'number' || !Number.isFinite(sizeSol) || sizeSol < SIZE.min || sizeSol > SIZE.max) throw invalid(`sizeSol must be ${SIZE.min}–${SIZE.max}.`);
    const format = readFormat(input.format);
    return async (client) => playbookResult(LST_HEALTH, { ...(await assessLst({ tokenAddress, poolAddress, sizeSol }, client)), format });
  },
};
