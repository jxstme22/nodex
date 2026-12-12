import { AppError } from '../errors.mjs';
import { parseTimestamp } from './market.mjs';
import { PLATFORM_SLICE_TOOLS } from './platform-slice.mjs';
import { POOL_MOVE_TOOLS } from './pool-move.mjs';

const TOOL_ID = 'cn.solana.scout_pool_move';
const HOUR_MS = 3_600_000;
const [screenTool] = PLATFORM_SLICE_TOOLS;
const [briefTool] = POOL_MOVE_TOOLS;
const { limit: _limit, enrich: _enrich, ...screenProperties } = screenTool.inputSchema.properties;
const { poolAddress: _address, ...briefProperties } = briefTool.inputSchema.properties;
const properties = { ...screenProperties, ...briefProperties };
const SELECTION_RULE = 'Select the first pool in scout rank with a reported transaction count, two distinct mints, and a creation time before the brief window ends.';

function prepareInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !Object.hasOwn(properties, key))) {
    throw new AppError('Provide a JSON object containing only supported tool arguments.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  const {
    before, lookbackHours = briefProperties.lookbackHours.default,
    includeLiquidity = briefProperties.includeLiquidity.default,
    confirmTransactions = briefProperties.confirmTransactions.default, ...filters
  } = input;
  const { minimum, maximum } = briefProperties.lookbackHours;
  if (!Number.isInteger(lookbackHours) || lookbackHours < minimum || lookbackHours > maximum) {
    throw new AppError(`lookbackHours must be a whole number between ${minimum} and ${maximum}.`, { code: 'INVALID_ARGUMENT', status: 400 });
  }
  if (typeof includeLiquidity !== 'boolean' || typeof confirmTransactions !== 'boolean') {
    throw new AppError('includeLiquidity and confirmTransactions must be booleans.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  const cutoff = before === undefined ? null : parseTimestamp(before, 'before');
  if (cutoff !== null && Math.floor(cutoff / HOUR_MS) < lookbackHours) {
    throw new AppError('The observation window must start at or after the Unix epoch.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return {
    prepareScreen: screenTool.prepare({ ...filters, enrich: false }),
    cutoff, lookbackHours, includeLiquidity, confirmTransactions,
  };
}

function choosePool(candidates, windowEnd) {
  const index = candidates.findIndex(({ baseToken, quoteToken, createdAt, transactions24h }) =>
    transactions24h !== null && baseToken && quoteToken && baseToken.address !== quoteToken.address && Date.parse(createdAt) < windowEnd);
  return index < 0 ? null : { rank: index + 1, candidate: candidates[index] };
}

async function runScoutBrief(client, { prepareScreen, cutoff, ...briefOptions }) {
  const before = cutoff ?? Date.now();
  const windowEnd = Math.floor(before / HOUR_MS) * HOUR_MS;
  const { data: scout, meta: scoutMeta } = await prepareScreen(client);
  const selected = choosePool(scout.candidates, windowEnd);
  const coverage = [...scout.coverage];
  const selection = {
    rule: SELECTION_RULE,
    requestedBefore: new Date(before).toISOString(),
    briefWindowEnd: new Date(windowEnd).toISOString(),
    selected,
  };
  const output = { network: 'solana', scout, selection, brief: null, coverage, attribution: scoutMeta.attribution };
  const finish = (status) => ({ status, data: { ...output, status }, meta: { provider: 'cryptonode', fetchedAt: new Date().toISOString() } });

  if (scout.status === 'failed') {
    output.briefStatus = 'skipped';
    output.briefReason = 'scout_failed';
    return finish('failed');
  }
  if (!selected) {
    output.briefStatus = 'skipped';
    output.briefReason = 'no_eligible_candidate';
    return finish('no_data');
  }

  const { address, baseToken, quoteToken } = selected.candidate;
  try {
    const brief = await briefTool.prepare({ ...briefOptions, poolAddress: address, before: selection.requestedBefore })(client);
    output.brief = brief.data;
    output.briefStatus = brief.status;
    coverage.push(...brief.data.coverage);
    if (brief.status === 'no_data') return finish('no_data');
    const pairMatches = brief.data.pool?.baseTokenAddress === baseToken.address && brief.data.pool?.quoteTokenAddress === quoteToken.address;
    output.poolPairMatch = pairMatches ? 'match' : 'disagree';
    return finish(scout.status === 'partial' || brief.status === 'partial' || !pairMatches ? 'partial' : 'complete');
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    output.briefStatus = 'failed';
    output.briefError = { code: error.code, message: error.message };
    const sourceCoverage = error.details?.coverage;
    if (Array.isArray(sourceCoverage)) coverage.push(...sourceCoverage);
    return finish('failed');
  }
}

export const SCOUT_POOL_MOVE_TOOLS = [{
  id: TOOL_ID,
  name: 'Scout and Brief a Solana Pool',
  description: 'Screen recently observed Solana pools and investigate one ranked candidate with closed candles, trades, and optional liquidity and transaction evidence.',
  tags: ['solana', 'launch', 'scout', 'price move', 'why it moved', 'pools', 'trades', 'evidence'],
  provider: 'cryptonode',
  sourceProviders: briefTool.sourceProviders,
  requiredSourceProviders: briefTool.requiredSourceProviders,
  sourceSelection: true,
  maxProviderCalls: 1 + briefTool.maxProviderCalls,
  endpoint: 'POST /v1/execute',
  required: [],
  input: {
    ...Object.fromEntries(Object.keys(properties).map((key) => [key, screenTool.input[key] ?? briefTool.input[key]])),
    before: 'RFC 3339 cutoff for the brief (default run start)',
  },
  inputSchema: {
    type: 'object', required: [], additionalProperties: false,
    properties: {
      ...properties,
      before: { ...briefProperties.before, description: 'Optional RFC 3339 cutoff for the brief only. The scout always uses current data.' },
    },
  },
  examples: [{ maxAgeHours: 24, minLiquidityUsd: 25_000, lookbackHours: 6 }],
  docsUrl: screenTool.docsUrl,
  estimateProviderCalls(input) {
    const { includeLiquidity, confirmTransactions } = prepareInput(input);
    return 4 + Number(includeLiquidity) + Number(confirmTransactions);
  },
  providerRequirements(input) {
    const { confirmTransactions } = prepareInput(input);
    return { mode: 'all', providers: confirmTransactions ? ['coingecko', 'solana'] : ['coingecko'] };
  },
  prepare(input) {
    const policy = prepareInput(input);
    return (client) => runScoutBrief(client, policy);
  },
}];
