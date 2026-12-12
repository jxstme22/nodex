import { parseJupiterInput, runJupiterQuoteCheck } from '../tools/swap-quote.mjs';
import { compareNumbers, ensureKeys, number, playbookResult, readFormat, riskLevel, signal, FORMAT_SCHEMA } from './contract.mjs';
import { assessTokenSafety } from './token-safety.mjs';

export const PRE_TRADE_ID = 'pb.solana.pre_trade_check';
const QUOTE = 'jupiter-quote';
const PRICES = 'prices';

export const PRE_TRADE_THRESHOLDS = Object.freeze({
  valueGapBps: { warning: -100, critical: -300 },
  referenceDivergenceBps: 300,
  routeSteps: 3,
});

function quoteSignals(check) {
  const signals = [];
  const data = check.data;
  if (check.status === 'no_data' && data.reason === 'no_route') {
    signals.push(signal({ id: 'route', core: true, severity: 'critical', title: 'Jupiter found no route for this trade.', sources: [QUOTE] }));
    return signals;
  }
  if (!data.route) {
    signals.push(signal({ id: 'route', core: true, severity: 'unknown', title: 'A Jupiter quote could not be fetched.', sources: [QUOTE] }));
    return signals;
  }
  signals.push(signal({
    id: 'route', core: true, severity: data.route.steps.length > PRE_TRADE_THRESHOLDS.routeSteps ? 'info' : 'ok',
    title: `Jupiter routes this trade through ${data.route.steps.length} step${data.route.steps.length === 1 ? '' : 's'}: ${data.route.steps.map((step) => step.label ?? 'unknown').join(' → ')}.`,
    value: data.route.steps.length, sources: [QUOTE],
  }));
  const gap = number(data.comparison?.gapBps);
  if (gap === null) {
    signals.push(signal({ id: 'value_gap', severity: 'unknown', title: 'The quote could not be valued against CoinGecko reference prices.', sources: [QUOTE, PRICES] }));
  } else {
    const { warning, critical } = PRE_TRADE_THRESHOLDS.valueGapBps;
    const severity = gap <= critical ? 'critical' : gap <= warning ? 'warning'
      : gap >= PRE_TRADE_THRESHOLDS.referenceDivergenceBps ? 'warning' : 'ok';
    const title = gap >= PRE_TRADE_THRESHOLDS.referenceDivergenceBps
      ? `The quote is worth ${gap} bps more than the CoinGecko reference. The reference may be stale or the market may be moving.`
      : `The quote output is ${gap} bps versus the input at CoinGecko reference prices.`;
    signals.push(signal({ id: 'value_gap', severity, title, value: gap, threshold: { ...PRE_TRADE_THRESHOLDS.valueGapBps, divergence: PRE_TRADE_THRESHOLDS.referenceDivergenceBps }, sources: [QUOTE, PRICES] }));
  }
  const out = data.quote.outAmount ? BigInt(data.quote.outAmount) : null;
  const minimum = data.route.minimumOutAmount ? BigInt(data.route.minimumOutAmount) : null;
  if (out && minimum !== null && out > 0n) {
    const floorBps = Number(((out - minimum) * 10_000n) / out);
    signals.push(signal({
      id: 'slippage_floor', severity: 'info',
      title: `The minimum output is ${floorBps} bps below the quoted output at the requested slippage.`,
      value: floorBps, sources: [QUOTE],
    }));
  }
  return signals;
}

export const PRE_TRADE = {
  id: PRE_TRADE_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Pre-trade Check',
  description: 'Before a Solana swap, get one answer: a live Jupiter route valued against CoinGecko reference prices, the minimum output at your slippage, and a token safety check of the token you receive.',
  tags: ['playbook', 'solana', 'swap', 'trade', 'pre-trade', 'jupiter', 'quote', 'slippage', 'rug', 'should I swap', 'before buying'],
  provider: 'cryptonode',
  sourceProviders: ['jupiter', 'coingecko', 'solana', 'raydium'],
  requiredSourceProviders: ['jupiter', 'coingecko', 'solana'],
  sourceSelection: true,
  // Jupiter quote check (4) plus Token Safety on the output token (7).
  maxProviderCalls: 11,
  endpoint: 'POST /v1/runs',
  required: ['inputMint', 'outputMint', 'amount'],
  input: {
    inputMint: 'string (Solana mint you pay with)', outputMint: 'string (Solana mint you receive)',
    amount: 'raw unsigned integer string (input amount)', slippageBps: 'integer (optional, default 50)', format: 'compact (default) or full',
  },
  examples: [{ inputMint: 'So11111111111111111111111111111111111111112', outputMint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', amount: '100000000' }],
  inputSchema: {
    type: 'object',
    properties: {
      inputMint: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      outputMint: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      amount: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
      slippageBps: { type: 'integer', minimum: 0, maximum: 10_000, default: 50 },
      format: FORMAT_SCHEMA,
    },
    required: ['inputMint', 'outputMint', 'amount'], additionalProperties: false,
  },
  composes: ['cn.solana.jupiter_quote_check', 'pb.solana.token_safety'],
  providerRequirements: () => ({ mode: 'all', providers: ['jupiter', 'coingecko', 'solana'] }),
  prepare(input) {
    ensureKeys(input, ['inputMint', 'outputMint', 'amount', 'slippageBps', 'format']);
    const { format, ...trade } = input;
    const request = parseJupiterInput(trade);
    const output = readFormat(format);
    return async (client) => {
      const [check, safety] = await Promise.all([
        runJupiterQuoteCheck(request, client),
        assessTokenSafety(request.outputMint, client),
      ]);
      const signals = [
        ...quoteSignals(check),
        ...safety.signals.map((item) => ({ ...item, id: `output_${item.id}` })),
      ];
      const coverage = [...check.data.coverage, ...safety.coverage];
      const quoteOk = Boolean(check.data.route);
      const safetyOk = safety.status !== 'failed';
      const complete = quoteOk && check.status === 'complete' && safety.status === 'complete';
      const status = !quoteOk && !safetyOk ? 'failed' : complete ? 'complete' : 'partial';
      const { quote, route, comparison } = check.data;
      const checks = [
        compareNumbers('tradeValueUsd', {
          coingeckoInput: number(comparison?.inputValueUsd), jupiterRouteOutput: number(comparison?.outputValueUsd),
        }, { tolerancePct: Math.abs(PRE_TRADE_THRESHOLDS.valueGapBps.warning) / 100, note: 'Input valued at CoinGecko prices versus Jupiter’s quoted output valued at CoinGecko prices.' }),
        ...safety.checks.map((item) => ({ ...item, subject: 'outputToken' })),
      ];
      return playbookResult(PRE_TRADE, {
        status, format: output,
        subject: { network: 'solana', inputMint: request.inputMint, outputMint: request.outputMint, amount: request.amount, slippageBps: request.slippageBps },
        summary: {
          trade: {
            inAmount: quote.inAmount, outAmount: quote.outAmount ?? null, minimumOutAmount: route?.minimumOutAmount ?? null,
            slippageBps: quote.slippageBps ?? request.slippageBps, quotedAt: quote.quotedAt ?? null,
            route: route ? route.steps.map(({ label, percent }) => ({ label, percent })) : [],
          },
          valuation: {
            inputValueUsd: comparison?.inputValueUsd ?? null, outputValueUsd: comparison?.outputValueUsd ?? null,
            gapBps: number(comparison?.gapBps), priceImpactPctReported: route?.priceImpactPctReported ?? null,
          },
          outputToken: { riskLevel: safetyOk ? riskLevel(safety.signals) : 'unknown', ...safety.summary },
        },
        signals,
        checks,
        coverage,
        caveats: [
          'A quote is an indication. The executed amount can differ with block, route, and liquidity changes.',
          ...safety.caveats.map((caveat) => `Output token: ${caveat}`),
        ],
        details: { quoteCheck: check.data, outputTokenSafety: safety.details },
      });
    };
  },
};

