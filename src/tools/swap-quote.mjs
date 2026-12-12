import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';

const TOOL_ID = 'cn.solana.swap_quote_check';
const PRICE_DOCS = 'https://docs.coingecko.com/reference/onchain-simple-price';
const MINT_DOCS = 'https://solana.com/developers/docs/rpc/http/getaccountinfo';
const DEFAULT_MAX_AGE = 120;
const MAX_AGE_LIMIT = 900;
const MAX_U64 = (1n << 64n) - 1n;
const RAW_PATTERN = '^(0|[1-9][0-9]{0,19})$';
const POSITIVE_RAW_PATTERN = '^[1-9][0-9]{0,19}$';
const RAW_AMOUNT = new RegExp(RAW_PATTERN);
const TIMESTAMP = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
const mintSchema = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };
const properties = {
  inputMint: mintSchema,
  outputMint: mintSchema,
  inAmount: { type: 'string', pattern: POSITIVE_RAW_PATTERN, description: 'Positive raw input token amount as an unsigned 64-bit integer string.' },
  outAmount: { type: 'string', pattern: POSITIVE_RAW_PATTERN, description: 'Positive raw output token amount as an unsigned 64-bit integer string.' },
  quotedAt: { type: 'string', format: 'date-time', description: 'RFC 3339 timestamp for the supplied quote.' },
  maxAgeSeconds: { type: 'integer', minimum: 1, maximum: MAX_AGE_LIMIT, default: DEFAULT_MAX_AGE },
  feeMint: mintSchema,
  feeAmount: { type: 'string', pattern: RAW_PATTERN, description: 'Optional caller-reported raw fee amount in feeMint units.' },
  slippageBps: { type: 'integer', minimum: 0, maximum: 10_000, description: 'Optional caller-reported slippage tolerance in basis points.' },
  priceImpactBps: { type: 'number', description: 'Optional caller-reported signed price impact in basis points.' },
};
const required = ['inputMint', 'outputMint', 'inAmount', 'outAmount', 'quotedAt'];
const nonBillableRunErrors = new Set([
  'GATEWAY_KEY_REVOKED', 'GATEWAY_QUOTA_EXCEEDED', 'GATEWAY_USAGE_BUSY', 'RUN_CALL_LIMIT_EXCEEDED', 'RUN_NOT_ACTIVE',
]);
const missingDataErrors = new Set(['COINGECKO_NOT_FOUND', 'SOLANA_ACCOUNT_NOT_FOUND', 'SOLANA_ACCOUNT_NOT_MINT']);

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rawAmount(value, name, allowZero = false) {
  if (typeof value !== 'string' || !RAW_AMOUNT.test(value) || BigInt(value) > MAX_U64 || (!allowZero && value === '0')) {
    const range = allowZero ? '0 to' : '1 to';
    throw invalid(`${name} must be a raw integer string from ${range} ${MAX_U64}.`);
  }
  return value;
}

function quoteTimestamp(value) {
  const match = typeof value === 'string' && value.length <= 40 ? TIMESTAMP.exec(value) : null;
  const parsed = match ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > Date.now()) {
    throw invalid('quotedAt must be an RFC 3339 timestamp with a time zone, between 1970 and now.');
  }
  const [, year, month, day] = match;
  if (Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) {
    throw invalid('quotedAt must be a valid calendar date.');
  }
  return parsed;
}

function parseInput(input) {
  if (!isRecord(input) || Object.keys(input).some((name) => !Object.hasOwn(properties, name))) {
    throw invalid('Provide a JSON object containing only supported quote check arguments.');
  }
  const inputMint = validateTokenAddress(input.inputMint);
  const outputMint = validateTokenAddress(input.outputMint);
  if (inputMint === outputMint) throw invalid('inputMint and outputMint must be different.');
  const inAmount = rawAmount(input.inAmount, 'inAmount');
  const outAmount = rawAmount(input.outAmount, 'outAmount');
  const quotedAtMs = quoteTimestamp(input.quotedAt);
  const maxAgeSeconds = input.maxAgeSeconds === undefined ? DEFAULT_MAX_AGE : input.maxAgeSeconds;
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > MAX_AGE_LIMIT) {
    throw invalid(`maxAgeSeconds must be an integer from 1 to ${MAX_AGE_LIMIT}.`);
  }

  const hasFeeMint = Object.hasOwn(input, 'feeMint');
  const hasFeeAmount = Object.hasOwn(input, 'feeAmount');
  if (hasFeeMint !== hasFeeAmount) throw invalid('Provide both feeMint and feeAmount, or omit both.');
  const fee = hasFeeMint ? { mint: validateTokenAddress(input.feeMint), amountRaw: rawAmount(input.feeAmount, 'feeAmount', true) } : null;
  const { slippageBps = null, priceImpactBps = null } = input;
  if (Object.hasOwn(input, 'slippageBps') && (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000)) {
    throw invalid('slippageBps must be an integer from 0 to 10000.');
  }
  if (Object.hasOwn(input, 'priceImpactBps') && !Number.isFinite(priceImpactBps)) {
    throw invalid('priceImpactBps must be a finite number.');
  }
  const quote = {
    source: 'caller', inputMint, outputMint, inAmount, outAmount, quotedAt: new Date(quotedAtMs).toISOString(),
    fee, slippageBps, priceImpactBps,
  };
  return { quote, quotedAtMs, maxAgeSeconds };
}

function decimalPrice(value) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || text.length > 128) return null;
  const parts = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,3}))?$/i.exec(text);
  if (!parts) return null;
  const [, whole, fraction = '', exponent = '0'] = parts;
  const units = BigInt(whole + fraction);
  const scale = fraction.length - Number(exponent);
  if (units === 0n || scale > 400 || scale < -308) return null;
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale };
}

function decimalString({ units, scale }) {
  if (!scale || units === 0n) return units.toString();
  const sign = units < 0n ? '-' : '';
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, '0');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return `${sign}${digits.slice(0, -scale)}${fraction ? `.${fraction}` : ''}`;
}

function compareValues(input, output) {
  const commonScale = Math.max(input.scale, output.scale);
  const inputUnits = input.units * 10n ** BigInt(commonScale - input.scale);
  const outputUnits = output.units * 10n ** BigInt(commonScale - output.scale);
  const scaledGap = (outputUnits - inputUnits) * 1_000_000n;
  const sign = scaledGap < 0n ? -1n : 1n;
  const rounded = (scaledGap * sign + inputUnits / 2n) / inputUnits * sign;
  return {
    status: 'available', basis: 'gross_reference_usd',
    inputValueUsd: decimalString(input), outputValueUsd: decimalString(output),
    gapBps: decimalString({ units: rounded, scale: 2 }),
  };
}

function invalidProviderResponse(message, code, meta) {
  return new AppError(message, { code, status: 502, details: meta });
}

function sourceMetadata({ requestId, fetchedAt, sourceUrl, upstreamStatus, latencyMs } = {}) {
  return { requestId, fetchedAt, sourceUrl, upstreamStatus, latencyMs };
}

async function readSource(identity, request) {
  try {
    const { data, meta } = await request();
    return { data, coverage: { ...identity, ...sourceMetadata(meta), status: 'success' } };
  } catch (error) {
    if (!(error instanceof AppError) || nonBillableRunErrors.has(error.code)) return { fatal: error };
    const status = missingDataErrors.has(error.code) ? 'unavailable' : 'failed';
    return { data: null, coverage: { ...identity, ...sourceMetadata(error.details), status, error: error.code, message: error.message } };
  }
}

async function readMarket(client, addresses) {
  const path = `/onchain/simple/networks/solana/token_price/${addresses.map(encodeURIComponent).join(',')}`;
  const { data, meta } = await client.get(path, { include_inactive_source: true }, { toolId: TOOL_ID });
  const attributes = data?.data?.attributes;
  if (!isRecord(attributes?.token_prices)) {
    throw invalidProviderResponse('CoinGecko returned an unexpected market price response.', 'COINGECKO_INVALID_RESPONSE', meta);
  }
  return { data: attributes, meta };
}

async function readMint(client, address) {
  if (!client.solana) throw new AppError('Solana RPC is unavailable.', { code: 'SOLANA_RPC_NOT_CONFIGURED', status: 503 });
  const { data, meta } = await client.solana.getMint(address, { toolId: TOOL_ID });
  if (data?.address !== address) {
    throw invalidProviderResponse('Solana RPC returned a different mint address.', 'SOLANA_RPC_MINT_MISMATCH', meta);
  }
  if (!Number.isInteger(data.decimals) || data.decimals < 0 || data.decimals > 255 || !Number.isSafeInteger(data.slot) || data.slot < 0) {
    throw invalidProviderResponse('Solana RPC did not return valid finalized mint units.', 'SOLANA_RPC_INVALID_RESPONSE', meta);
  }
  return { data, meta };
}

function referencePrice(market, address, policy) {
  if (!market) return { price: null, ageReason: 'price_source_unavailable', lastTradeAtMs: null };
  const price = decimalPrice(market.token_prices[address]);
  const timestamp = market.last_trade_timestamp?.[address];
  const seconds = typeof timestamp === 'string' && /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : timestamp;
  const lastTradeAtMs = Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8_640_000_000_000 ? seconds * 1_000 : null;
  const { checkedAtMs, maxAgeMs } = policy;
  let ageReason = null;
  if (!price) ageReason = 'price_missing_or_invalid';
  else if (lastTradeAtMs === null) ageReason = 'last_trade_timestamp_unknown';
  else if (lastTradeAtMs > checkedAtMs) ageReason = 'last_trade_timestamp_in_future';
  else if (checkedAtMs - lastTradeAtMs > maxAgeMs) ageReason = 'reference_stale';
  return { price, ageReason, lastTradeAtMs };
}

function quoteLeg(address, amount, mint, market, policy) {
  const { price, ageReason, lastTradeAtMs } = referencePrice(market, address, policy);
  const issues = [];
  if (!mint.data) issues.push(mint.coverage.error ?? 'finalized_mint_unavailable');
  if (ageReason) issues.push(ageReason);
  const units = mint.data ? { units: BigInt(amount), scale: mint.data.decimals } : null;
  const value = issues.length ? null : { units: units.units * price.units, scale: units.scale + price.scale };
  const reference = {
    tokenAddress: address, status: value ? 'available' : 'unavailable', issues,
    amountRaw: amount, amountTokens: units ? decimalString(units) : null,
    decimals: mint.data?.decimals ?? null, finalizedMintSlot: mint.data?.slot ?? null,
    priceUsd: price ? decimalString(price) : null,
    lastTradeAt: lastTradeAtMs === null ? null : new Date(lastTradeAtMs).toISOString(),
    lastTradeOffsetSeconds: lastTradeAtMs === null ? null : (lastTradeAtMs - policy.quotedAtMs) / 1_000,
    referenceValueUsd: value ? decimalString(value) : null,
    evidenceIds: ['prices', mint.coverage.id],
  };
  return { reference, value };
}

const GAP_NOTE = 'Gap is output reference USD value divided by input reference USD value minus one, expressed in basis points rounded to two decimal places.';
const CALLER_NOTES = [
  GAP_NOTE,
  'Each price is a market reference from a CoinGecko-selected pool. A positive trade offset means the last reported trade was after the caller’s quote timestamp.',
  'Fee, slippage tolerance and price impact are caller-reported. The comparison uses the supplied amounts as-is and makes no fee adjustment.',
];
const JUPITER_NOTES = [
  GAP_NOTE,
  'Each price is a market reference from a CoinGecko-selected pool. A positive trade offset means the last reported trade was after the Jupiter quote was fetched.',
  'The quote is a Jupiter ExactIn route at the requested slippage. Price impact and route fees are as reported by Jupiter. The comparison uses the quoted outAmount before slippage.',
  'A quote is an indication, not an executed trade. Execution can differ with block, route, and liquidity changes.',
];

function summarize({ quote, maxAgeSeconds, notes = CALLER_NOTES, extra = {} }, checkedAtMs, coverage, { status, reason, comparison = null, references = null }) {
  const checkedAt = new Date(checkedAtMs).toISOString();
  const data = {
    network: 'solana', status, reason, quote, ...extra,
    policy: { checkedAt, maxAgeSeconds, priceScope: 'coingecko_selected_pool' },
    comparison: comparison ?? { status: 'unavailable', basis: 'gross_reference_usd', gapBps: null },
    references, coverage,
    notes,
    attribution: { label: 'Market data powered by CoinGecko API', url: 'https://www.coingecko.com/en/api/' },
  };
  return { data, status, meta: { provider: 'cryptonode', fetchedAt: checkedAt } };
}

async function runQuoteCheck(input, client, leadingCoverage = []) {
  const { quote, quotedAtMs, maxAgeSeconds } = input;
  const maxAgeMs = maxAgeSeconds * 1_000;
  const startedAtMs = Date.now();
  const sources = [
    { id: 'prices', provider: 'coingecko', docsUrl: PRICE_DOCS },
    { id: 'input-mint', provider: 'solana', tokenAddress: quote.inputMint, commitment: 'finalized', docsUrl: MINT_DOCS },
    { id: 'output-mint', provider: 'solana', tokenAddress: quote.outputMint, commitment: 'finalized', docsUrl: MINT_DOCS },
  ];
  if (startedAtMs - quotedAtMs > maxAgeMs) {
    const coverage = [...leadingCoverage, ...sources.map((source) => ({ ...source, status: 'skipped', reason: 'quote_expired' }))];
    return summarize(input, startedAtMs, coverage, { status: 'no_data', reason: 'quote_expired' });
  }

  const results = await Promise.all([
    readSource(sources[0], () => readMarket(client, [quote.inputMint, quote.outputMint])),
    readSource(sources[1], () => readMint(client, quote.inputMint)),
    readSource(sources[2], () => readMint(client, quote.outputMint)),
  ]);
  const failedRun = results.find((result) => Object.hasOwn(result, 'fatal'));
  if (failedRun) throw failedRun.fatal;
  const [market, inputMint, outputMint] = results;
  const checkedAtMs = Date.now();
  const coverage = [...leadingCoverage, ...results.map((result) => result.coverage)];
  if (checkedAtMs - quotedAtMs > maxAgeMs) {
    return summarize(input, checkedAtMs, coverage, { status: 'no_data', reason: 'quote_expired_during_lookup' });
  }

  const policy = { quotedAtMs, checkedAtMs, maxAgeMs };
  const inputLeg = quoteLeg(quote.inputMint, quote.inAmount, inputMint, market.data, policy);
  const outputLeg = quoteLeg(quote.outputMint, quote.outAmount, outputMint, market.data, policy);
  const references = { input: inputLeg.reference, output: outputLeg.reference };
  if (inputLeg.value && outputLeg.value) {
    const comparison = compareValues(inputLeg.value, outputLeg.value);
    return summarize(input, checkedAtMs, coverage, { status: 'complete', reason: null, comparison, references });
  }
  if (inputLeg.value || outputLeg.value) {
    return summarize(input, checkedAtMs, coverage, { status: 'partial', reason: 'one_reference_unavailable', references });
  }
  const status = coverage.some((source) => source.status === 'failed') ? 'failed' : 'no_data';
  return summarize(input, checkedAtMs, coverage, { status, reason: 'references_unavailable', references });
}

const JUPITER_ID = 'cn.solana.jupiter_quote_check';
const JUPITER_DOCS = 'https://dev.jup.ag/docs/api-reference/swap/quote';
const JUPITER_MAX_AGE = 60;
const jupiterProperties = {
  inputMint: mintSchema,
  outputMint: mintSchema,
  amount: { type: 'string', pattern: POSITIVE_RAW_PATTERN, description: 'Positive raw input token amount (ExactIn) as an unsigned 64-bit integer string.' },
  slippageBps: { type: 'integer', minimum: 0, maximum: 10_000, default: 50, description: 'Slippage tolerance sent to Jupiter, in basis points.' },
};
const jupiterRequired = ['inputMint', 'outputMint', 'amount'];

export function parseJupiterInput(input) {
  if (!isRecord(input) || Object.keys(input).some((name) => !Object.hasOwn(jupiterProperties, name))) {
    throw invalid('Provide a JSON object containing only inputMint, outputMint, amount, and optional slippageBps.');
  }
  const inputMint = validateTokenAddress(input.inputMint);
  const outputMint = validateTokenAddress(input.outputMint);
  if (inputMint === outputMint) throw invalid('inputMint and outputMint must be different.');
  const amount = rawAmount(input.amount, 'amount');
  const slippageBps = input.slippageBps === undefined ? 50 : input.slippageBps;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw invalid('slippageBps must be an integer from 0 to 10000.');
  }
  return { inputMint, outputMint, amount, slippageBps };
}

export async function runJupiterQuoteCheck(request, client) {
  if (!client.jupiter) {
    throw new AppError('Jupiter is not configured for this gateway.', { code: 'JUPITER_NOT_CONFIGURED', status: 503 });
  }
  const identity = { id: 'jupiter-quote', provider: 'jupiter', docsUrl: JUPITER_DOCS };
  const fetched = await readSource(identity, () => client.jupiter.getQuote(request, { toolId: JUPITER_ID }));
  if (Object.hasOwn(fetched, 'fatal')) throw fetched.fatal;
  if (!fetched.data) {
    const checkedAtMs = Date.now();
    const noRoute = fetched.coverage.error === 'JUPITER_NO_ROUTE';
    const coverage = [noRoute ? { ...fetched.coverage, status: 'unavailable' } : fetched.coverage];
    return summarize(
      { quote: { source: 'jupiter', ...request, outAmount: null }, maxAgeSeconds: JUPITER_MAX_AGE, notes: JUPITER_NOTES },
      checkedAtMs, coverage,
      { status: noRoute ? 'no_data' : 'failed', reason: noRoute ? 'no_route' : 'quote_source_failed' },
    );
  }

  const jupiter = fetched.data;
  const quotedAtMs = Date.parse(fetched.coverage.fetchedAt);
  const quote = {
    source: 'jupiter', inputMint: jupiter.inputMint, outputMint: jupiter.outputMint,
    inAmount: jupiter.inAmount, outAmount: jupiter.outAmount, quotedAt: new Date(quotedAtMs).toISOString(),
    fee: null, slippageBps: jupiter.slippageBps, priceImpactBps: null,
  };
  const route = {
    swapMode: jupiter.swapMode,
    minimumOutAmount: jupiter.otherAmountThreshold,
    priceImpactPctReported: jupiter.priceImpactPct,
    contextSlot: jupiter.contextSlot,
    steps: jupiter.route,
    evidenceIds: ['jupiter-quote'],
  };
  return runQuoteCheck(
    { quote, quotedAtMs, maxAgeSeconds: JUPITER_MAX_AGE, notes: JUPITER_NOTES, extra: { route } },
    client, [fetched.coverage],
  );
}

export const SWAP_QUOTE_TOOLS = [
  {
    id: TOOL_ID,
    name: 'Solana swap quote check',
    description: 'Compare a caller-supplied swap quote with recent CoinGecko prices for the exact Solana mints. Uses finalized token decimals and returns evidence for the USD value gap.',
    tags: ['solana', 'swap', 'quote', 'price', 'slippage', 'fees', 'execution'],
    provider: 'cryptonode',
    sourceProviders: ['coingecko', 'solana'],
    requiredSourceProviders: ['coingecko', 'solana'],
    maxProviderCalls: 3,
    endpoint: 'POST /v1/execute',
    docsUrl: PRICE_DOCS,
    required,
    input: {
      inputMint: 'string (Solana mint)', outputMint: 'string (Solana mint)',
      inAmount: 'raw unsigned integer string', outAmount: 'raw unsigned integer string', quotedAt: 'RFC 3339 timestamp',
      maxAgeSeconds: 'integer (optional, default 120)', feeMint: 'string (optional)', feeAmount: 'raw unsigned integer string (optional)',
      slippageBps: 'integer (optional)', priceImpactBps: 'number (optional)',
    },
    inputSchema: { type: 'object', properties, required, additionalProperties: false, dependentRequired: { feeMint: ['feeAmount'], feeAmount: ['feeMint'] } },
    prepare(input) {
      const parsed = parseInput(input);
      return (client) => runQuoteCheck(parsed, client);
    },
  },
];

SWAP_QUOTE_TOOLS.push({
  id: JUPITER_ID,
  name: 'Solana Jupiter quote check',
  description: 'Fetch a live Jupiter ExactIn swap quote and compare it with recent CoinGecko prices for the exact Solana mints. Returns the route, minimum output, and evidence for the USD value gap.',
  tags: ['solana', 'swap', 'quote', 'jupiter', 'route', 'aggregator', 'price', 'slippage', 'execution'],
  provider: 'cryptonode',
  sourceProviders: ['jupiter', 'coingecko', 'solana'],
  requiredSourceProviders: ['jupiter', 'coingecko', 'solana'],
  maxProviderCalls: 4,
  endpoint: 'POST /v1/execute',
  docsUrl: JUPITER_DOCS,
  required: jupiterRequired,
  input: {
    inputMint: 'string (Solana mint)', outputMint: 'string (Solana mint)',
    amount: 'raw unsigned integer string (input amount)', slippageBps: 'integer (optional, default 50)',
  },
  examples: [{ inputMint: 'So11111111111111111111111111111111111111112', outputMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '100000000' }],
  inputSchema: { type: 'object', properties: jupiterProperties, required: jupiterRequired, additionalProperties: false },
  prepare(input) {
    const request = parseJupiterInput(input);
    return (client) => runJupiterQuoteCheck(request, client);
  },
});
