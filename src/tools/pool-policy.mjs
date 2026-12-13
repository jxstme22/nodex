import { AppError } from '../errors.mjs';
import { boundedInteger, validateTokenAddress } from '../validation.mjs';

export const POOL_MEGAFILTER_SORT = 'h24_tx_count_desc';
export const POOL_MEGAFILTER_SORTS = Object.freeze([POOL_MEGAFILTER_SORT, 'm5_trending', 'reserve_in_usd_desc', 'pool_created_at_desc']);
const DEX_ID_PATTERN = '^[a-z0-9][a-z0-9_-]{0,63}$';
const DEX_ID = new RegExp(DEX_ID_PATTERN);

export const POOL_FILTER_SCHEMA = {
  maxAgeHours: { type: 'integer', minimum: 1, maximum: 168, default: 24 },
  minLiquidityUsd: { type: 'integer', minimum: 1, maximum: 100_000_000, default: 25_000 },
  minVolume24hUsd: { type: 'integer', minimum: 0, maximum: 100_000_000 },
  dexId: { type: 'string', pattern: DEX_ID_PATTERN },
  quoteMint: { type: 'string' },
};

export function validatePoolMegafilterArgs({
  maxAgeHours = POOL_FILTER_SCHEMA.maxAgeHours.default,
  minLiquidityUsd = POOL_FILTER_SCHEMA.minLiquidityUsd.default,
  minVolume24hUsd, dexId, quoteMint,
} = {}, network = 'solana') {
  if (!Number.isInteger(maxAgeHours) || !Number.isInteger(minLiquidityUsd)) {
    throw new AppError('maxAgeHours and minLiquidityUsd must be integers.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  if (minVolume24hUsd !== undefined && !Number.isSafeInteger(minVolume24hUsd)) {
    throw new AppError('minVolume24hUsd must be an integer.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  if (dexId !== undefined && (typeof dexId !== 'string' || !DEX_ID.test(dexId))) {
    throw new AppError('dexId must be a CoinGecko DEX identifier.', { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return {
    maxAgeHours: boundedInteger(maxAgeHours, { name: 'maxAgeHours', max: POOL_FILTER_SCHEMA.maxAgeHours.maximum }),
    minLiquidityUsd: boundedInteger(minLiquidityUsd, { name: 'minLiquidityUsd', max: POOL_FILTER_SCHEMA.minLiquidityUsd.maximum }),
    ...(minVolume24hUsd === undefined ? {} : {
      minVolume24hUsd: boundedInteger(minVolume24hUsd, { name: 'minVolume24hUsd', min: 0, max: POOL_FILTER_SCHEMA.minVolume24hUsd.maximum }),
    }),
    ...(dexId === undefined ? {} : { dexId }),
    ...(quoteMint === undefined ? {} : { quoteMint: validateTokenAddress(quoteMint, network) }),
  };
}
