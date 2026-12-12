import { AppError } from '../errors.mjs';
import { attempt } from './sources.mjs';

export const BITCOIN_ID = 'bitcoin';
// The mint is used only to corroborate the native USD price. It is not the subject of the outlook.
export const CBBTC_MINT = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
const HOUR_MS = 3_600_000;
const WINDOWS = {
  '1h': { duration: HOUR_MS, query: { days: 7, interval: 'hourly' }, grace: 10 * 60_000 },
  '4h': { duration: 4 * HOUR_MS, query: { days: 14 }, grace: 10 * 60_000 },
  '1d': { duration: 24 * HOUR_MS, query: { days: 90, interval: 'daily' }, grace: 40 * 60_000 },
};
// Canonical CoinGecko identifiers for distinct spot exchanges. Keep exchange subsidiaries
// and duplicate market identifiers out of this list so one operator gets one price.
const USD_VENUES = new Map([
  ['gdax', 'Coinbase'], ['kraken', 'Kraken'], ['bitstamp', 'Bitstamp'],
  ['gemini', 'Gemini'], ['bitfinex', 'Bitfinex'], ['crypto_com', 'Crypto.com'],
]);
export const VENUE_MAX_AGE_SECONDS = 600;
export const VENUE_MIN_VOLUME_USD = 10_000;

const sourcePrefix = (coinId) => coinId === BITCOIN_ID ? 'coingecko-btc' : 'coingecko-market';

function invalidResponse(meta) {
  return new AppError('CoinGecko returned an invalid coin market response.', {
    code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: meta,
  });
}

export function readCoinHistory(client, toolId, coinId, interval, now, count) {
  const { duration, query, grace } = WINDOWS[interval];
  return attempt({ id: `${sourcePrefix(coinId)}-${interval}`, provider: 'coingecko' }, async () => {
    const { data, meta } = await client.get(`/coins/${encodeURIComponent(coinId)}/ohlc`, { vs_currency: 'usd', ...query, precision: 'full' }, { toolId });
    if (!Array.isArray(data) || data.some((row) => !Array.isArray(row) || row.length !== 5)) throw invalidResponse(meta);
    // CoinGecko's market OHLC timestamps are closes, unlike the Solana pool candle timestamps.
    if (data.some(([end, open, high, low, close]) => !Number.isSafeInteger(end) || end < duration
      || end % duration !== 0 || ![open, high, low, close].every((price) => Number.isFinite(price) && price > 0 && price <= 1e15)
      || low > Math.min(open, close) || high < Math.max(open, close))) throw invalidResponse(meta);
    const rows = data.filter(([end]) => end <= now).sort((left, right) => right[0] - left[0]).slice(0, count);
    const boundary = Math.floor(now / duration) * duration;
    const lastClose = rows[0]?.[0];
    const timely = lastClose === boundary || (now - boundary <= grace && lastClose === boundary - duration);
    const usable = timely && rows.length === count && rows.every(([end], index) => end === lastClose - index * duration);
    const candles = rows.map(([end, open, high, low, close]) => ({
      startAt: new Date(end - duration).toISOString(), endAt: new Date(end).toISOString(), open, high, low, close,
    }));
    return { data: { candles, usable, chartReady: timely && candles.length >= 2 }, meta };
  }, { missingCodes: ['COINGECKO_NOT_FOUND'] });
}

export function readCoinSpot(client, toolId, coinId) {
  return attempt({ id: `${sourcePrefix(coinId)}-spot`, provider: 'coingecko' }, async () => {
    const { data, meta } = await client.get('/simple/price', {
      ids: coinId, vs_currencies: 'usd', include_last_updated_at: true, include_24hr_vol: true,
    }, { toolId });
    const spot = Object.hasOwn(data ?? {}, coinId) ? data[coinId] : null;
    if (!Number.isFinite(spot?.usd) || spot.usd <= 0 || spot.usd > 1e15) throw invalidResponse(meta);
    const updatedAtMs = spot.last_updated_at * 1_000;
    return {
      data: {
        priceUsd: spot.usd,
        updatedAtMs: Number.isSafeInteger(updatedAtMs) && updatedAtMs > 0 ? updatedAtMs : null,
        volume24hUsd: Number.isFinite(spot.usd_24h_vol) && spot.usd_24h_vol >= 0 ? spot.usd_24h_vol : null,
      },
      meta,
    };
  }, { missingCodes: ['COINGECKO_NOT_FOUND'] });
}

export function readCoinVenues(client, toolId, coinId) {
  return attempt({ id: 'coingecko-market-tickers', provider: 'coingecko' }, async () => {
    const { data, meta } = await client.get(`/coins/${encodeURIComponent(coinId)}/tickers`, {
      exchange_ids: [...USD_VENUES.keys()].join(','), order: 'volume_desc', page: 1,
    }, { toolId });
    if (!Array.isArray(data?.tickers)) throw invalidResponse(meta);
    const now = Date.now();
    const venues = new Map();
    for (const ticker of data.tickers) {
      const id = ticker?.market?.identifier;
      const priceUsd = ticker?.last;
      const volume24hUsd = ticker?.converted_volume?.usd;
      const tradedAtMs = Date.parse(ticker?.last_traded_at);
      const age = (now - tradedAtMs) / 1_000;
      if (!USD_VENUES.has(id) || ticker.coin_id !== coinId || ticker.target !== 'USD'
        || ticker.is_anomaly !== false || ticker.is_stale !== false
        || !Number.isFinite(priceUsd) || priceUsd <= 0 || priceUsd > 1e15
        || !Number.isFinite(volume24hUsd) || volume24hUsd < VENUE_MIN_VOLUME_USD
        || !(age >= -10 && age <= VENUE_MAX_AGE_SECONDS)) continue;
      const existing = venues.get(id);
      if (!existing || volume24hUsd > existing.volume24hUsd) {
        venues.set(id, { id, name: USD_VENUES.get(id), priceUsd, volume24hUsd, tradedAt: new Date(tradedAtMs).toISOString() });
      }
    }
    return { data: [...venues.values()].sort((left, right) => right.volume24hUsd - left.volume24hUsd).slice(0, 2), meta };
  }, { missingCodes: ['COINGECKO_NOT_FOUND'] });
}
