import { AppError } from '../errors.mjs';
import { POOL_FILTER_SCHEMA } from '../tools/pool-policy.mjs';
import { POOL_FOCUS, prepareSolanaPoolScout, runSolanaPoolScout, SCOUT_MAX_CANDIDATES } from '../workflows/solana-pool-scout.mjs';
import { compareValues, ensureKeys, playbookResult, readFormat, riskLevel, signal, sortSignals, FORMAT_SCHEMA } from './contract.mjs';
import { TOKEN_SAFETY_THRESHOLDS } from './token-safety.mjs';

export const LAUNCH_TRIAGE_ID = 'pb.solana.launch_triage';
const RISK_ORDER = ['low', 'elevated', 'unknown', 'high'];
const FILTERS = Object.keys(POOL_FILTER_SCHEMA);

async function readMint(tokenAddress, client) {
  const id = `mint:${tokenAddress}`;
  const identity = { id, provider: 'solana', toolId: 'solana.rpc.mint' };
  try {
    const { executeTool } = await import('../registry.mjs');
    const { data, meta } = await executeTool('solana.rpc.mint', { tokenAddress }, client);
    return { data, coverage: { ...identity, requestId: meta?.requestId, fetchedAt: meta?.fetchedAt, status: 'success' } };
  } catch (error) {
    return {
      data: null,
      coverage: { ...identity, requestId: error?.details?.requestId, fetchedAt: error?.details?.fetchedAt, status: 'failed', error: error instanceof AppError ? error.code : 'UPSTREAM_ERROR' },
    };
  }
}

function authority(kind, mint, reported, sources) {
  const label = kind === 'mint' ? 'Mint authority' : 'Freeze authority';
  if (mint) {
    const active = mint[`${kind}Authority`] !== null;
    return signal({ id: `${kind}_authority`, core: true, severity: active ? 'critical' : 'ok', title: `${label} is ${active ? 'active' : 'revoked'} on-chain.`, sources: [sources.mint] });
  }
  if (reported === 'yes' || reported === 'no') {
    return signal({ id: `${kind}_authority`, core: true, severity: reported === 'yes' ? 'critical' : 'ok', title: `${label} is ${reported === 'yes' ? 'active' : 'revoked'} according to CoinGecko.`, sources: [sources.token] });
  }
  return signal({ id: `${kind}_authority`, core: true, severity: 'unknown', title: `${label} is unavailable.`, sources: [sources.mint, sources.token] });
}

function assessCandidate(candidate, mint) {
  const tokenSource = candidate.sourceIds.find((id) => id.startsWith('base-token:')) ?? 'base-token';
  const sources = { mint: mint?.coverage.id ?? 'mint', token: tokenSource, pools: 'pools' };
  const { securitySignals = {} } = candidate;
  const signals = [
    authority('mint', mint?.data, securitySignals.mintAuthority, sources),
    authority('freeze', mint?.data, securitySignals.freezeAuthority, sources),
  ];
  const top10 = securitySignals.top10HolderPct;
  const { warning, critical } = TOKEN_SAFETY_THRESHOLDS.top10HolderPct;
  signals.push(top10 === null || top10 === undefined
    ? signal({ id: 'top10_holder_concentration', severity: 'unknown', title: 'Top 10 holder share is unavailable.', sources: [sources.token] })
    : signal({
      id: 'top10_holder_concentration', severity: top10 >= critical ? 'critical' : top10 >= warning ? 'warning' : 'ok',
      title: `Top 10 holders hold ${top10}% of reported supply.`, value: top10, threshold: { warning, critical }, sources: [sources.token],
    }));
  const liquidity = candidate.liquidityUsd;
  const floor = TOKEN_SAFETY_THRESHOLDS.liquidityUsd;
  signals.push(signal({
    id: 'liquidity', severity: liquidity < floor.critical ? 'critical' : liquidity < floor.warning ? 'warning' : 'ok',
    title: `Pool liquidity is ${Math.round(liquidity)} USD.`, value: liquidity, threshold: floor, sources: [sources.pools],
  }));
  signals.push(signal({
    id: 'pool_age', severity: 'info', title: `The pool is ${candidate.ageHours} hours old.`, value: candidate.ageHours, sources: [sources.pools],
  }));
  return sortSignals(signals);
}

export const LAUNCH_TRIAGE = {
  id: LAUNCH_TRIAGE_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Launch Triage',
  description: 'Find new Solana pools by trading activity, volume pace, liquidity or age. Check token permissions and holder concentration. The default screen ranks risk first.',
  tags: ['playbook', 'solana', 'launch', 'new', 'pools', 'triage', 'screen', 'scout', 'memecoin', 'pump', 'shortlist', 'new tokens', 'trenching', 'discovery'],
  provider: 'cryptonode',
  sourceProviders: ['coingecko', 'solana'],
  requiredSourceProviders: ['coingecko'],
  maxProviderCalls: 1 + 2 * SCOUT_MAX_CANDIDATES,
  endpoint: 'POST /v1/runs',
  required: [],
  input: {
    ...Object.fromEntries(FILTERS.map((name) => [name, 'optional pool filter'])),
    focus: 'optional selection order within the first page: traders5m, volume5m, pace, liquidity or newest',
    limit: `integer 1–${SCOUT_MAX_CANDIDATES} (optional, default ${SCOUT_MAX_CANDIDATES})`, format: 'compact (default) or full',
  },
  examples: [{ maxAgeHours: 24, minLiquidityUsd: 25000, limit: 5 }],
  inputSchema: {
    type: 'object',
    properties: {
      ...POOL_FILTER_SCHEMA,
      focus: { type: 'string', enum: Object.keys(POOL_FOCUS) },
      limit: { type: 'integer', minimum: 1, maximum: SCOUT_MAX_CANDIDATES, default: SCOUT_MAX_CANDIDATES },
      format: FORMAT_SCHEMA,
    },
    required: [], additionalProperties: false,
  },
  composes: ['cg.onchain.pool_megafilter', 'cg.onchain.token_info', 'solana.rpc.mint'],
  estimateProviderCalls: ({ limit = SCOUT_MAX_CANDIDATES } = {}) => 1 + 2 * limit,
  prepare(input = {}) {
    ensureKeys(input, [...FILTERS, 'limit', 'format', 'focus']);
    const { format, focus, ...filters } = input;
    if (focus !== undefined && (typeof focus !== 'string' || !Object.hasOwn(POOL_FOCUS, focus))) {
      throw new AppError('Unknown pool focus.', { code: 'INVALID_ARGUMENT', status: 400 });
    }
    const scout = prepareSolanaPoolScout({ ...filters, enrich: true });
    const output = readFormat(format);
    return async (client) => {
      const report = await runSolanaPoolScout(scout, client, { withActivity: true, focus });
      const tokens = [...new Set(report.candidates.flatMap((candidate) => candidate.baseToken ? [candidate.baseToken.address] : []))];
      const mints = new Map(await Promise.all(tokens.map(async (address) => [address, await readMint(address, client)])));
      const screened = report.candidates.map((candidate) => {
        const mint = candidate.baseToken ? mints.get(candidate.baseToken.address) : null;
        const signals = assessCandidate(candidate, mint);
        return {
          poolAddress: candidate.address, name: candidate.name, dex: candidate.dex,
          baseToken: candidate.baseToken, quoteToken: candidate.quoteToken,
          ageHours: candidate.ageHours, createdAt: candidate.createdAt, liquidityUsd: candidate.liquidityUsd, volume24hUsd: candidate.volume24hUsd,
          transactions24h: candidate.transactions24h,
          ...(candidate.activity && { activity: candidate.activity }),
          riskLevel: riskLevel(signals),
          signals: output === 'full' ? signals : signals.filter(({ severity }) => ['critical', 'warning', 'unknown'].includes(severity)),
        };
      });
      if (!focus) screened.sort((a, b) => RISK_ORDER.indexOf(a.riskLevel) - RISK_ORDER.indexOf(b.riskLevel)
        || (b.transactions24h ?? -1) - (a.transactions24h ?? -1) || b.liquidityUsd - a.liquidityUsd);
      const shortlist = screened.map((entry, index) => ({ rank: index + 1, ...entry }));
      // On-chain authority versus CoinGecko's report for each shortlisted base token.
      const state = (value) => (value === 'yes' ? 'active' : value === 'no' ? 'revoked' : null);
      const checks = report.candidates.flatMap((candidate) => {
        const address = candidate.baseToken?.address;
        const mint = address ? mints.get(address)?.data : null;
        if (!address) return [];
        return ['mint', 'freeze'].map((kind) => compareValues(`${kind}Authority`, {
          solana: mint ? (mint[`${kind}Authority`] === null ? 'revoked' : 'active') : null,
          coingecko: state(candidate.securitySignals?.[`${kind}Authority`]),
        }, { subject: address }));
      }).filter(({ agree }) => agree !== null);
      const coverage = [
        ...report.coverage.map((item) => ({ ...item, id: item.id ?? item.toolId })),
        ...[...mints.values()].map(({ coverage: item }) => item),
      ];
      const status = report.status === 'failed' ? 'failed' : !shortlist.length ? 'no_data'
        : coverage.every((item) => item.status === 'success') && report.status === 'complete' ? 'complete' : 'partial';
      const counts = Object.fromEntries(RISK_ORDER.map((level) => [level, shortlist.filter((entry) => entry.riskLevel === level).length]));
      const signals = shortlist.length ? [signal({
        id: 'shortlist', severity: 'info',
        title: `${shortlist.length} pools screened: ${counts.low} low, ${counts.elevated} elevated, ${counts.unknown} unknown, ${counts.high} high risk.`,
        value: counts, sources: ['pools'],
      })] : [];
      const result = playbookResult(LAUNCH_TRIAGE, {
        status, format: output,
        subject: { network: 'solana', policy: report.policy },
        summary: { scannedPoolCount: report.scannedPoolCount, riskCounts: counts, shortlist },
        signals,
        checks,
        coverage,
        caveats: [
          ...report.caveats,
          'Volume pace compares the last 5 minutes with the average 5-minute volume in the preceding 55 minutes. An incomplete hour or missing baseline has no ratio.',
          'A new pool can trade an older token. Address counts cannot establish unique people or organic demand.',
          focus ? `Ranked by ${focus} within the sampled page, missing values last. High-risk pools can rank first.`
            : 'Ranking puts lower risk levels first, then more 24-hour transactions. It is a screening order, not a recommendation.',
          'Signals for each pool describe its base token. Rug-check the token with the Token Safety Check before trading.',
        ],
        details: { candidates: report.candidates },
      });
      // A screen with candidates is useful even when every candidate is high risk.
      result.data.riskLevel = shortlist.length ? (counts.low ? 'low' : counts.elevated ? 'elevated' : counts.unknown ? 'unknown' : 'high') : 'unknown';
      result.data.riskBasis = 'For a screen, riskLevel is the lowest risk level among shortlisted pools.';
      return result;
    };
  },
};
