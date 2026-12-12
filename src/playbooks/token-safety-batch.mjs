import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { compareValues, ensureKeys, invalid, number, playbookResult, readFormat, riskLevel, round, signal, sortSignals, FORMAT_SCHEMA } from './contract.mjs';
import { attempt, readJupiterPrices, readMint } from './sources.mjs';
import { authoritySignal, extensionSignals, flag, gradedSignal, TOKEN_SAFETY_THRESHOLDS } from './token-safety.mjs';

export const TOKEN_SAFETY_BATCH_ID = 'pb.solana.token_safety_batch';
const MAX_TOKENS = 10;
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const RISK_TO_SEVERITY = { high: 'critical', elevated: 'warning', unknown: 'unknown', low: 'ok' };

async function readTokenInfo(client, address, index) {
  const path = `/onchain/networks/solana/tokens/${encodeURIComponent(address)}/info`;
  return attempt({ id: `cg.onchain.token_info#${index}`, provider: 'coingecko', toolId: 'cg.onchain.token_info' }, async () => {
    const { data, meta } = await client.get(path, {}, { toolId: TOKEN_SAFETY_BATCH_ID });
    const attributes = data?.data?.attributes;
    if (!attributes || typeof attributes !== 'object') {
      throw new AppError('CoinGecko returned an unexpected token response.', { code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: meta });
    }
    return {
      data: {
        name: typeof attributes.name === 'string' ? attributes.name.slice(0, 120) : null,
        symbol: typeof attributes.symbol === 'string' ? attributes.symbol.slice(0, 40) : null,
        mintAuthority: attributes.mint_authority ?? null,
        freezeAuthority: attributes.freeze_authority ?? null,
        honeypot: attributes.is_honeypot ?? null,
        top10Pct: number(attributes.holders?.distribution_percentage?.top_10),
        verified: typeof attributes.gt_verified === 'boolean' ? attributes.gt_verified : null,
      },
      meta,
    };
  }, { missingCodes: ['COINGECKO_NO_DATA', 'COINGECKO_NOT_FOUND'] });
}

function assessToken(address, index, mintSource, infoSource, price) {
  const mint = mintSource.data;
  const info = infoSource.data;
  const signals = [
    authoritySignal('mint', mint, info?.mintAuthority),
    authoritySignal('freeze', mint, info?.freezeAuthority),
  ];
  if (mint?.program === TOKEN_2022) signals.push(...extensionSignals(mint));
  const honeypot = flag(info?.honeypot);
  signals.push(honeypot === null
    ? signal({ id: 'honeypot', severity: 'unknown', title: 'Honeypot status is unavailable.', sources: [infoSource.coverage.id] })
    : signal({ id: 'honeypot', severity: honeypot ? 'critical' : 'ok', title: honeypot ? 'CoinGecko flags this token as a honeypot.' : 'Not flagged as a honeypot by CoinGecko.', value: honeypot, sources: [infoSource.coverage.id] }));
  signals.push(gradedSignal({
    id: 'top10_holder_concentration', value: info?.top10Pct ?? null, thresholds: TOKEN_SAFETY_THRESHOLDS.top10HolderPct, unit: '%',
    label: 'Top 10 holders hold this share of supply', sources: [infoSource.coverage.id],
  }));
  const liquidity = price?.priced ? price.liquidityUsd : null;
  signals.push(price && !price.priced
    ? signal({ id: 'liquidity', severity: 'warning', title: 'Jupiter cannot price this token, which usually means little or no tradable liquidity.', sources: ['jupiter-price'] })
    : gradedSignal({ id: 'liquidity', value: liquidity === null ? null : round(liquidity), thresholds: TOKEN_SAFETY_THRESHOLDS.liquidityUsd, unit: ' USD', label: 'Liquidity reported by Jupiter', sources: ['jupiter-price'], higherIsWorse: false }));
  // The token's own signals reference their sources by id; mint reads use the per-token coverage id.
  const ordered = sortSignals(signals.map((item) => ({ ...item, sources: item.sources.map((source) => (source === 'solana.rpc.mint' ? mintSource.coverage.id : source === 'cg.onchain.token_info' ? infoSource.coverage.id : source)) })));
  const level = mint || info ? riskLevel(ordered) : 'unknown';
  const authorityState = (active) => (active === null || active === undefined ? null : active ? 'active' : 'revoked');
  const checks = [
    ...['mint', 'freeze'].map((kind) => compareValues(`${kind}Authority`, {
      solana: mint ? authorityState(mint[`${kind}Authority`] !== null) : null,
      coingecko: authorityState(flag(info?.[`${kind}Authority`])),
    }, { subject: address })),
    compareValues('decimals', { solana: mint?.decimals ?? null, jupiter: price?.priced ? price.decimals : null }, { subject: address }),
  ];
  return {
    row: {
      tokenAddress: address,
      symbol: info?.symbol ?? null,
      name: info?.name ?? null,
      riskLevel: level,
      issues: ordered.filter(({ severity }) => ['critical', 'warning'].includes(severity)).map(({ id, severity, title }) => ({ id, severity, title })),
      authorities: mint ? { mint: mint.mintAuthority === null ? 'revoked' : 'active', freeze: mint.freezeAuthority === null ? 'revoked' : 'active' } : null,
      program: mint?.program ?? null,
      top10HolderPct: info?.top10Pct ?? null,
      priceUsd: price?.priced ? price.usdPrice : null,
      liquidityUsd: liquidity === null ? null : round(liquidity),
      signals: ordered.map(({ id, severity, value }) => ({ id, severity, value })),
    },
    summarySignal: signal({
      id: `token:${address}`, core: true, severity: RISK_TO_SEVERITY[level],
      title: `${info?.symbol ?? `${address.slice(0, 4)}…${address.slice(-4)}`}: risk ${level}${ordered[0] && ['critical', 'warning'].includes(ordered[0].severity) ? `. ${ordered[0].title}` : '.'}`,
      value: level, sources: [mintSource.coverage.id, infoSource.coverage.id, 'jupiter-price'],
    }),
    checks,
  };
}

export async function assessTokenBatch(addresses, client) {
  const [prices, ...perToken] = await Promise.all([
    readJupiterPrices(client, addresses, TOKEN_SAFETY_BATCH_ID),
    ...addresses.map((address, index) => Promise.all([
      readMint(client, address, TOKEN_SAFETY_BATCH_ID, `solana.rpc.mint#${index}`),
      readTokenInfo(client, address, index),
    ])),
  ]);
  const results = addresses.map((address, index) => assessToken(address, index, perToken[index][0], perToken[index][1], prices.data?.get(address) ?? null));
  const coverage = [prices.coverage, ...perToken.flat().map(({ coverage: item }) => item)];
  const anyToken = perToken.some(([mint, info]) => mint.data || info.data);
  const status = !anyToken ? 'failed' : coverage.every(({ status: state }) => state === 'success') ? 'complete' : 'partial';
  const rows = results.map(({ row }) => row);
  const counts = Object.fromEntries(['high', 'elevated', 'unknown', 'low'].map((level) => [level, rows.filter((row) => row.riskLevel === level).length]));
  return {
    status,
    subject: { network: 'solana', tokenAddresses: addresses },
    summary: { tokens: rows, riskCounts: counts, highestRisk: rows.filter((row) => row.riskLevel === 'high').map(({ tokenAddress, symbol }) => ({ tokenAddress, symbol })) },
    signals: results.map(({ summarySignal }) => summarySignal),
    checks: results.flatMap(({ checks }) => checks),
    coverage,
    caveats: [
      'Batch mode checks authorities, Token-2022 extensions, honeypot flag, holder concentration, and Jupiter liquidity for each token. Run Token Safety Check on a single token for pools, LP locks, and market age.',
      'Each token signal grades that token. The run’s riskLevel is the worst token.',
    ],
    details: { tokens: rows },
  };
}

export const TOKEN_SAFETY_BATCH = {
  id: TOKEN_SAFETY_BATCH_ID,
  kind: 'playbook',
  playbookVersion: 1,
  name: 'Batch Token Safety',
  description: `Screen up to ${MAX_TOKENS} Solana tokens in one run: on-chain mint and freeze authority, Token-2022 traps, CoinGecko honeypot flag and holder concentration, and Jupiter liquidity for each, with a risk level per token and authority cross-checks. Built for watchlists and portfolio sweeps.`,
  tags: ['playbook', 'solana', 'token', 'safety', 'batch', 'bulk', 'watchlist', 'portfolio', 'screen', 'rug', 'authority', 'honeypot'],
  provider: 'cryptonode',
  sourceProviders: ['solana', 'coingecko', 'jupiter'],
  requiredSourceProviders: ['solana', 'coingecko'],
  sourceSelection: true,
  maxProviderCalls: 1 + 2 * MAX_TOKENS,
  endpoint: 'POST /v1/runs',
  required: ['tokenAddresses'],
  input: { tokenAddresses: `array of 2–${MAX_TOKENS} Solana mints`, format: 'compact (default) or full' },
  examples: [{ tokenAddresses: ['DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'] }],
  inputSchema: {
    type: 'object',
    properties: {
      tokenAddresses: { type: 'array', items: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' }, minItems: 2, maxItems: MAX_TOKENS, uniqueItems: true },
      format: FORMAT_SCHEMA,
    },
    required: ['tokenAddresses'], additionalProperties: false,
  },
  composes: ['solana.rpc.mint', 'cg.onchain.token_info', 'jup.price'],
  providerRequirements: () => ({ mode: 'all', providers: ['solana', 'coingecko'] }),
  estimateProviderCalls: (input = {}) => 1 + 2 * (Array.isArray(input.tokenAddresses) ? input.tokenAddresses.length : MAX_TOKENS),
  prepare(input) {
    ensureKeys(input, ['tokenAddresses', 'format']);
    const { tokenAddresses } = input;
    if (!Array.isArray(tokenAddresses) || tokenAddresses.length < 2 || tokenAddresses.length > MAX_TOKENS || new Set(tokenAddresses).size !== tokenAddresses.length) {
      throw invalid(`tokenAddresses must list 2–${MAX_TOKENS} different mints.`);
    }
    const addresses = tokenAddresses.map((address) => validateTokenAddress(address, 'solana'));
    const format = readFormat(input.format);
    return async (client) => playbookResult(TOKEN_SAFETY_BATCH, { ...(await assessTokenBatch(addresses, client)), format });
  },
};
