import { AppError } from '../errors.mjs';
import { validateTokenAddress } from '../validation.mjs';

// Single-source tools for Jupiter and Raydium. Each makes one provider call and returns the
// provider's answer with typed fields. They make no judgement; Playbooks do that.
const MINT_SCHEMA = { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' };

function invalid(message) {
  return new AppError(message, { code: 'INVALID_ARGUMENT', status: 400 });
}

function onlyKeys(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('arguments must be a JSON object.');
  const unknown = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknown) throw invalid(`Unsupported argument: ${unknown}.`);
}

function requireJupiter(client) {
  if (!client.jupiter || client.jupiter.configured === false) {
    throw new AppError('Jupiter is not configured on this gateway.', { code: 'JUPITER_API_KEY_MISSING', status: 503 });
  }
  return client.jupiter;
}

export const JUPITER_PRICE = {
  id: 'jup.price',
  name: 'Jupiter token prices',
  description: 'Get Jupiter’s current USD price for up to 50 Solana mints, with the block it was computed at, 24-hour change, and liquidity. Mints Jupiter cannot price reliably come back unpriced.',
  tags: ['price', 'jupiter', 'solana', 'token', 'usd', 'batch', 'liquidity', 'quote'],
  provider: 'jupiter',
  maxProviderCalls: 1,
  endpoint: 'GET /price/v3',
  docsUrl: 'https://dev.jup.ag/docs/price',
  required: ['tokenAddresses'],
  input: { tokenAddresses: 'array of 1–50 Solana mints' },
  inputSchema: {
    type: 'object',
    properties: { tokenAddresses: { type: 'array', items: MINT_SCHEMA, minItems: 1, maxItems: 50, uniqueItems: true } },
    required: ['tokenAddresses'], additionalProperties: false,
  },
  examples: [{ tokenAddresses: ['So11111111111111111111111111111111111111112', 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'] }],
  prepare(input) {
    onlyKeys(input, ['tokenAddresses']);
    const { tokenAddresses } = input;
    if (!Array.isArray(tokenAddresses) || tokenAddresses.length < 1 || tokenAddresses.length > 50) throw invalid('tokenAddresses must list 1–50 mints.');
    const mints = [...new Set(tokenAddresses.map((address) => validateTokenAddress(address, 'solana')))];
    return async (client) => {
      const { data, meta } = await requireJupiter(client).getPrices(mints, { toolId: JUPITER_PRICE.id });
      const priced = data.prices.filter(({ priced: ok }) => ok).length;
      return {
        status: priced === mints.length ? 'complete' : priced ? 'partial' : 'no_data',
        data: { network: 'solana', prices: data.prices, pricedCount: priced, requestedCount: mints.length, source: 'Jupiter Price API v3' },
        meta,
      };
    };
  },
};

export const JUPITER_LEND_TOKENS = {
  id: 'jup.lend.earn_tokens',
  name: 'Jupiter Lend earn markets',
  description: 'List Jupiter Lend Earn markets: supply and rewards APY, total deposits, the amount withdrawable right now, and the asset price Jupiter uses. Optionally filter to one underlying mint.',
  tags: ['jupiter', 'lend', 'lending', 'earn', 'yield', 'apy', 'deposit', 'stablecoin', 'usdc', 'withdraw', 'solana'],
  provider: 'jupiter',
  maxProviderCalls: 1,
  endpoint: 'GET /lend/v1/earn/tokens',
  docsUrl: 'https://dev.jup.ag/docs/lend/earn',
  required: [],
  input: { assetAddress: 'Solana mint of the underlying asset (optional)' },
  inputSchema: { type: 'object', properties: { assetAddress: MINT_SCHEMA }, required: [], additionalProperties: false },
  examples: [{ assetAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }],
  prepare(input = {}) {
    onlyKeys(input, ['assetAddress']);
    const assetAddress = input.assetAddress === undefined ? null : validateTokenAddress(input.assetAddress, 'solana');
    return async (client) => {
      const { data, meta } = await requireJupiter(client).getLendTokens({ toolId: JUPITER_LEND_TOKENS.id });
      const markets = data.tokens
        .filter((token) => !assetAddress || token.asset.mint === assetAddress)
        .map((token) => ({
          ...token,
          supplyApyPct: token.supplyRateBps === null ? null : token.supplyRateBps / 100,
          rewardsApyPct: token.rewardsRateBps === null ? null : token.rewardsRateBps / 100,
          totalApyPct: token.totalRateBps === null ? null : token.totalRateBps / 100,
          withdrawableSharePct: token.liquidity.withdrawable !== null && token.totalAssets
            ? Math.round((token.liquidity.withdrawable / token.totalAssets) * 10_000) / 100 : null,
        }));
      return {
        status: markets.length ? 'complete' : 'no_data',
        data: {
          network: 'solana', protocol: 'Jupiter Lend', assetAddress, markets,
          notes: ['Rates are annual percentages derived from Jupiter’s 1e4-scaled rates. Amounts are in units of the underlying asset.'],
        },
        meta,
      };
    };
  },
};

export const RAYDIUM_POOLS = {
  id: 'raydium.pools_by_mint',
  name: 'Raydium pools for a token',
  description: 'List Raydium pools that contain a Solana mint, largest first, with TVL, 24-hour volume, fee rate, pool program, and the share of LP that is burned or locked.',
  tags: ['raydium', 'pools', 'liquidity', 'lp', 'burn', 'locked', 'tvl', 'dex', 'solana', 'rug'],
  provider: 'raydium',
  maxProviderCalls: 1,
  endpoint: 'GET /pools/info/mint',
  docsUrl: 'https://docs.raydium.io/api-reference/api-v3/overview',
  required: ['tokenAddress'],
  input: { tokenAddress: 'string (Solana mint)', limit: 'integer 1–20 (optional, default 10)' },
  inputSchema: {
    type: 'object',
    properties: { tokenAddress: MINT_SCHEMA, limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 } },
    required: ['tokenAddress'], additionalProperties: false,
  },
  examples: [{ tokenAddress: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', limit: 5 }],
  prepare(input) {
    onlyKeys(input, ['tokenAddress', 'limit']);
    const tokenAddress = validateTokenAddress(input.tokenAddress, 'solana');
    const limit = input.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw invalid('limit must be an integer from 1 to 20.');
    return async (client) => {
      if (!client.raydium || client.raydium.configured === false) {
        throw new AppError('Raydium is not enabled on this gateway.', { code: 'RAYDIUM_DISABLED', status: 503 });
      }
      const { data, meta } = await client.raydium.getPoolsByMint(tokenAddress, { pageSize: limit }, { toolId: RAYDIUM_POOLS.id });
      return {
        status: data.pools.length ? 'complete' : 'no_data',
        data: {
          network: 'solana', ...data,
          notes: [
            'burnPercent is Raydium’s share of the pool’s liquidity that is burned or locked in Burn & Earn. Other lockers are not included.',
            'Raydium describes API values as lookup hints, not a settlement source.',
          ],
        },
        meta,
      };
    };
  },
};

export const SOURCE_TOOLS = [JUPITER_PRICE, JUPITER_LEND_TOKENS, RAYDIUM_POOLS];
