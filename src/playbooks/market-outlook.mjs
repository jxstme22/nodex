import { AppError } from '../errors.mjs';
import { pubkeyBytes } from '../solana-programs.mjs';
import { candleSource, loadCandles } from '../tools/market.mjs';
import { validateTokenAddress } from '../validation.mjs';
import { BITCOIN_ID, CBBTC_MINT, readCoinHistory, readCoinSpot, readCoinVenues, VENUE_MIN_VOLUME_USD } from './market-outlook-coin.mjs';
import { OUTLOOK_TIMEFRAMES } from './market-outlook-timeframes.mjs';
import { compareNumbers, ensureKeys, FORMAT_SCHEMA, invalid, number, playbookResult, readFormat, round, signal } from './contract.mjs';
import { attempt, readCoinGeckoPrice, readJupiterPrices, skipped } from './sources.mjs';

const ID = 'pb.solana.market_outlook';
const COIN_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const CANDLES = 50;
const CHART_CANDLES = 24;
const RANGE = 20;
const INDICATOR_PERIOD = 14;
const DAY_MS = 86_400_000;
const THRESHOLDS = Object.freeze({
  priceSpreadPct: 3,
  maxTradeAgeSeconds: 600,
  maxMinuteCloseAgeSeconds: 300,
  maxSlotLag: 1_500,
  futureSlotTolerance: 32,
  liquidityUsd: 100_000,
  volume24hUsd: 25_000,
  confirmationVolumeRatio: 1.25,
  maxRiskPct: 8,
  maxDistanceAtr: 2,
});
const BITCOIN_THRESHOLDS = Object.freeze({
  priceSpreadPct: 1,
  maxPriceAgeSeconds: 600,
  volume24hUsd: 100_000_000,
  proxyLiquidityUsd: 100_000,
});
const MARKET_THRESHOLDS = Object.freeze({
  priceSpreadPct: 2,
  maxPriceAgeSeconds: 600,
  volume24hUsd: 100_000,
  venueVolume24hUsd: VENUE_MIN_VOLUME_USD,
});
const LABELS = {
  unsupported_coin: 'CoinGecko could not find this coin ID.',
  unavailable_timeframe: 'CoinGecko does not have 15-minute candles for this market. Choose 1h, 4h, or 1d.',
  identity_unavailable: 'CoinGecko could not verify the CoinGecko ID.',
  missing_history: 'There are too few recent, consecutive candles to establish a trend.',
  unverified_pool: 'CoinGecko did not verify an established pool for both charts.',
  pair_changed: 'The two charts describe different trading pairs.',
  unverified_price: 'The two sources could not confirm a fresh price.',
  price_disagreement: 'CoinGecko and Jupiter disagree on the current price.',
  thin_market: 'Reported liquidity or trading volume is below the threshold.',
  unknown_market_depth: 'CoinGecko could not confirm liquidity and trading volume.',
  btc_price_disagreement: 'Native BTC and the cbBTC price check differ by more than 1%.',
  btc_unknown_depth: 'BTC trading volume or cbBTC liquidity was unavailable.',
  btc_thin_market: 'BTC trading volume or cbBTC liquidity is below the threshold.',
  market_price_unverified: 'A fresh quote from two distinct USD spot exchanges and the CoinGecko spot price are required.',
  market_price_disagreement: 'The USD exchange quotes or CoinGecko spot price differ by more than 2%.',
  market_unknown_volume: 'CoinGecko did not report 24-hour trading volume.',
  market_thin: 'Reported 24-hour trading volume is below $100,000.',
  weak_trend: 'The 4-hour and daily trends are not both rising.',
  poor_entry: 'The current price is outside the range for this setup.',
  wide_risk: 'The distance from the trigger to invalidation is too wide.',
};

const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const positive = (value) => Number.isFinite(value) && value > 0 ? value : null;
const nonnegative = (value) => Number.isFinite(value) && value >= 0 ? value : null;
const level = (value) => Number.isFinite(value) && value > 0 ? Number(value.toPrecision(10)) : null;

function solanaMint(value) {
  const address = validateTokenAddress(value, 'solana');
  if (!pubkeyBytes(address)) throw invalid('tokenAddress must be a 32-byte Solana mint.');
  return address;
}

async function resolveCoin(client, coinId) {
  return attempt({ id: 'coingecko-coin', provider: 'coingecko' }, async () => {
    const { data, meta } = await client.get(`/coins/${encodeURIComponent(coinId)}`, {
      localization: false, tickers: false, market_data: false, community_data: false, developer_data: false, sparkline: false,
    }, { toolId: ID });
    if (data?.id !== coinId) {
      throw new AppError('CoinGecko returned a different coin ID.', { code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: meta });
    }
    let tokenAddress = null;
    try {
      tokenAddress = solanaMint(data.platforms?.solana);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
    return { data: { tokenAddress, name: data.name ?? null, symbol: data.symbol ?? null }, meta };
  }, { missingCodes: ['COINGECKO_NOT_FOUND'] });
}

async function readPool(client, tokenAddress, now, timeframe) {
  return attempt({ id: 'coingecko-outlook-pool', provider: 'coingecko', toolId: 'cg.onchain.token_pools' }, async () => {
    const { data, meta } = await client.get(`/onchain/networks/solana/tokens/${tokenAddress}/pools`, {
      include: 'base_token,quote_token', sort: 'h24_volume_usd_liquidity_desc', page: 1,
    }, { toolId: ID });
    if (!Array.isArray(data?.data)) {
      throw new AppError('CoinGecko returned an invalid pool list.', { code: 'COINGECKO_INVALID_RESPONSE', status: 502, details: meta });
    }
    const oldestRequired = Math.floor(now / DAY_MS) * DAY_MS - CANDLES * DAY_MS;
    const mature = (row) => {
      const { attributes, relationships } = row ?? {};
      const pair = [relationships?.base_token?.data?.id, relationships?.quote_token?.data?.id];
      return typeof attributes?.address === 'string' && attributes.address.length <= 44
        && pubkeyBytes(attributes.address) && Date.parse(attributes.pool_created_at) <= oldestRequired
        && pair[0] !== pair[1] && pair.every((id) => typeof id === 'string' && id.startsWith('solana_'))
        && pair.includes(`solana_${tokenAddress}`);
    };
    const activityWindow = { '15m': 'm15', '1h': 'h1' }[timeframe];
    const eligible = data.data.filter(mature);
    const active = activityWindow ? eligible.filter(({ attributes }) => number(attributes.volume_usd?.[activityWindow]) > 0) : [];
    const deep = active.filter(({ attributes }) => number(attributes.reserve_in_usd) >= THRESHOLDS.liquidityUsd
      && number(attributes.volume_usd?.h24) >= THRESHOLDS.volume24hUsd);
    // A busy trailing window is more likely to have continuous candles than a single recent swap.
    // Keep CoinGecko's pool ranking as the tie-breaker when swap counts are equal or unknown.
    const sustainedWindow = timeframe === '15m' ? 'h6' : 'h24';
    const swaps = ({ attributes }) => {
      const { buys, sells } = attributes.transactions?.[sustainedWindow] ?? {};
      return (nonnegative(number(buys)) ?? 0) + (nonnegative(number(sells)) ?? 0);
    };
    const lead = (deep.length ? deep : active).sort((left, right) => swaps(right) - swaps(left))[0] ?? eligible[0];
    const pool = lead?.attributes;
    if (!pool) return { data: null, meta };
    const { relationships } = lead;
    return {
      data: {
        pool: { address: pool.address, name: pool.name ?? null, createdAt: pool.pool_created_at, liquidityUsd: number(pool.reserve_in_usd), volume24hUsd: number(pool.volume_usd?.h24) },
        pair: [relationships.base_token.data.id, relationships.quote_token.data.id].map((id) => id.slice('solana_'.length)),
      },
      meta,
    };
  }, { missingCodes: ['COINGECKO_NOT_FOUND'] });
}

function verifiesPair(scope, tokenAddress, pinnedPair) {
  const pair = [scope.baseTokenAddress, scope.quoteTokenAddress];
  return pair.every(Boolean) && pair[0] !== pair[1] && pair.includes(tokenAddress)
    && (!pinnedPair || pinnedPair.every((address) => pair.includes(address)));
}

async function readHistory(client, tokenAddress, source, interval, now) {
  return attempt({ id: `coingecko-${interval}`, provider: 'coingecko', toolId: 'cn.solana.candles' }, async () => {
    const { candles: rows, scope, durationMs, meta } = await loadCandles(client, ID, source, interval, now, CANDLES, { strict: true });
    const candles = rows.filter(({ volume }) => volume > 0);
    const lastClose = Math.floor(now / durationMs) * durationMs;
    const validHistory = verifiesPair(scope, tokenAddress, source.pair)
      && candles.every(({ startAt, open, high, low, close }) => (
        Date.parse(startAt) % durationMs === 0
        && [open, high, low, close].every((price) => price >= 1e-30 && price <= 1e15)
        && low <= Math.min(open, close) && high >= Math.max(open, close)
      ));
    const usable = validHistory && candles.length === CANDLES
      && candles.every(({ endAt }, index) => Date.parse(endAt) === lastClose - index * durationMs);
    const chartReady = validHistory && candles.length >= 2 && Date.parse(candles[0].endAt) >= lastClose - 2 * durationMs;
    return { data: { candles, scope, usable, chartReady }, meta };
  }, { missingCodes: ['COINGECKO_NO_DATA', 'COINGECKO_NOT_FOUND'] });
}

async function readMinuteClose(client, tokenAddress, source, now) {
  return attempt({ id: 'coingecko-minute', provider: 'coingecko', toolId: 'cn.solana.candles' }, async () => {
    const { candles, meta, scope } = await loadCandles(client, ID, source, '1m', now, 1, { strict: true });
    const candle = candles[0];
    const age = (now - Date.parse(candle?.endAt)) / 1_000;
    const fresh = candle?.volume > 0 && age >= 0 && age <= THRESHOLDS.maxMinuteCloseAgeSeconds
      && Date.parse(candle.startAt) % 60_000 === 0
      && verifiesPair(scope, tokenAddress, source.pair)
      && candle.low <= candle.close && candle.close <= candle.high;
    return { data: fresh ? { closeUsd: candle.close, closeAt: candle.endAt } : null, meta };
  }, { missingCodes: ['COINGECKO_NO_DATA', 'COINGECKO_NOT_FOUND'] });
}

function indicators(history) {
  if (!history?.usable) return null;
  const candles = history.candles;
  const last = candles[0];
  const closes = candles.map(({ close }) => close);
  const sma20 = average(closes.slice(0, 20));
  const sma50 = average(closes);
  const changes = closes.slice(0, INDICATOR_PERIOD).map((close, index) => close - closes[index + 1]);
  const gains = average(changes.map((change) => Math.max(change, 0)));
  const losses = average(changes.map((change) => Math.max(-change, 0)));
  const atr = average(candles.slice(0, INDICATOR_PERIOD).map(({ high, low }, index) => {
    const priorClose = closes[index + 1];
    return Math.max(high - low, Math.abs(high - priorClose), Math.abs(low - priorClose));
  }));
  const range = candles.slice(0, RANGE);
  const averageVolume = average(candles.slice(1, RANGE + 1).map(({ volume }) => volume));
  const relativeVolumeRatio = last.volume / averageVolume;
  const trend = last.close > sma20 && sma20 > sma50 ? 'rising'
    : last.close < sma20 && sma20 < sma50 ? 'falling' : 'mixed';
  return {
    trend, closeAt: last.endAt, closeUsd: level(last.close),
    sma20Usd: level(sma20), sma50Usd: level(sma50),
    rsi14: gains + losses === 0 ? 50 : round(100 * gains / (gains + losses), 1),
    atr14Usd: level(atr), atr14Pct: round(atr / last.close * 100),
    changePct: round((last.close / closes[1] - 1) * 100),
    relativeVolumeRatio: averageVolume > 0 && Number.isFinite(relativeVolumeRatio) ? round(relativeVolumeRatio) : null,
    supportUsd: level(Math.min(...range.map(({ low }) => low))),
    resistanceUsd: level(Math.max(...range.map(({ high }) => high))),
  };
}

function chartHistory(history, timeframe, now) {
  const { ms } = OUTLOOK_TIMEFRAMES[timeframe];
  const boundary = Math.floor(now / ms) * ms;
  const candles = history.candles.filter(({ startAt }) => Date.parse(startAt) >= boundary - CHART_CANDLES * ms).reverse()
    .map(({ startAt, open, high, low, close }) => ({ startAt, open, high, low, close }));
  return candles.length >= 2 ? { timeframe, candles } : null;
}

function readWindows(selectedTimeframe, load) {
  const timeframe = selectedTimeframe ?? '4h';
  const primary = load(timeframe);
  const daily = timeframe === '1d' ? primary : load('1d');
  return Promise.all([primary, daily]);
}

function summarizeWindows(selectedTimeframe, primaryHistory, dailyHistory, now, priceOnly = false) {
  const timeframe = selectedTimeframe ?? '4h';
  const primary = indicators(primaryHistory.data);
  const daily = timeframe === '1d' ? primary : indicators(dailyHistory.data);
  const chart = primary || (selectedTimeframe && primaryHistory.data?.chartReady)
    ? chartHistory(primaryHistory.data, timeframe, now) : null;
  const fourHour = timeframe === '4h' ? primary : null;
  return {
    primary, daily, chart,
    sources: [...new Set([primaryHistory.coverage.id, dailyHistory.coverage.id])],
    coverage: [...new Set([primaryHistory, dailyHistory])],
    bias: primary && daily ? primary.trend === daily.trend ? primary.trend : 'mixed' : 'unknown',
    signalValue: { fourHour: Boolean(fourHour), daily: Boolean(daily), ...(selectedTimeframe && { timeframe, selected: Boolean(primary) }) },
    summary: {
      fourHour, daily, scenarios: scenarios(primary, priceOnly, timeframe),
      ...(chart && { chart }),
      ...(selectedTimeframe && { timeframe, selectedWindow: primary }),
    },
    candles: {
      fourHour: timeframe === '4h' ? primaryHistory.data?.candles ?? [] : [],
      daily: dailyHistory.data?.candles ?? [],
      ...(selectedTimeframe && { selected: primaryHistory.data?.candles ?? [] }),
    },
  };
}

function tradeAgeSeconds(cg, now) {
  const age = (now - Date.parse(cg?.lastTradeAt)) / 1_000;
  return Number.isFinite(age) ? age : null;
}

function freshTrade(cg, now) {
  const age = tradeAgeSeconds(cg, now);
  return positive(cg?.priceUsd) !== null && age !== null && age >= -10 && age <= THRESHOLDS.maxTradeAgeSeconds;
}

function jupiterPrice(jup, slot) {
  const usd = jup?.priced ? positive(jup.usdPrice) : null;
  const slotLag = Number.isInteger(jup?.blockId) && Number.isInteger(slot?.slot) ? slot.slot - jup.blockId : null;
  const fresh = usd !== null && slotLag !== null && slotLag >= -THRESHOLDS.futureSlotTolerance && slotLag <= THRESHOLDS.maxSlotLag;
  return { usd, slotLag, fresh };
}

function readPriceSlot(client) {
  return client.solana?.getSlot
    ? attempt({ id: 'solana-slot', provider: 'solana' }, () => client.solana.getSlot({ toolId: ID }))
    : skipped({ id: 'solana-slot', provider: 'solana' }, 'not_configured');
}

function spotCheck({ tokenAddress, cg, minute, jup, slot, now }) {
  const cgUsd = positive(cg?.priceUsd);
  const { usd: jupUsd, slotLag, fresh: jupFresh } = jupiterPrice(jup, slot);
  const cgTradeAge = tradeAgeSeconds(cg, now);
  const cgFresh = freshTrade(cg, now);
  const minuteUsd = positive(minute?.closeUsd);
  const cgReference = cgFresh ? cgUsd : minuteUsd;
  const cgSource = !cgFresh && minuteUsd !== null ? 'coingecko-minute' : 'coingecko-price';
  const check = compareNumbers('spotPriceUsd', {
    [cgSource]: cgReference,
    'jupiter-price': jupFresh ? jupUsd : null,
  }, {
    tolerancePct: THRESHOLDS.priceSpreadPct, subject: tokenAddress,
    note: cgSource === 'coingecko-minute' ? 'CoinGecko’s latest active 1-minute close is the price reference.' : 'Only prices that passed freshness checks are compared.',
  });
  return {
    check, cgSource, prices: { coingeckoUsd: cgUsd, jupiterUsd: jupUsd, coingeckoFresh: cgFresh, jupiterFresh: jupFresh, coingeckoMinuteCloseUsd: minuteUsd },
    referenceUsd: check.agree === true ? level(cgReference / 2 + jupUsd / 2) : null,
    coingeckoTradeAgeSeconds: cgTradeAge === null ? null : Math.max(0, Math.floor(cgTradeAge)),
    jupiterSlotLag: slotLag,
  };
}

function bitcoinDepth(market) {
  if (market.proxyLiquidityUsd === null || market.volume24hUsd === null) return 'btc_unknown_depth';
  if (market.proxyLiquidityUsd < BITCOIN_THRESHOLDS.proxyLiquidityUsd || market.volume24hUsd < BITCOIN_THRESHOLDS.volume24hUsd) return 'btc_thin_market';
  return null;
}

function coinMarketDepth(market) {
  if (market.volume24hUsd === null) return 'market_unknown_volume';
  if (market.volume24hUsd < MARKET_THRESHOLDS.volume24hUsd) return 'market_thin';
  return null;
}

function setup(outlook, price, market, mode = 'solana', timeframe = '4h') {
  const { primary, daily, samePair, pinned } = outlook;
  const atr = primary?.atr14Usd;
  const triggerUsd = atr ? level(primary.resistanceUsd + atr * 0.1) : null;
  const invalidationUsd = triggerUsd === null ? null : level(triggerUsd - atr);
  const targetUsd = triggerUsd === null ? null : level(triggerUsd + atr * 2);
  const riskUsd = triggerUsd - invalidationUsd;
  const riskPct = triggerUsd === null || invalidationUsd === null ? null : riskUsd / triggerUsd * 100;
  const reasons = [];
  if (!primary || !daily) reasons.push('missing_history');
  if (mode === 'solana' && !pinned) reasons.push('unverified_pool');
  if (samePair === false) reasons.push('pair_changed');
  if (price.check.agree === null) reasons.push(mode === 'market' ? 'market_price_unverified' : 'unverified_price');
  if (price.check.agree === false) reasons.push({ bitcoin: 'btc_price_disagreement', market: 'market_price_disagreement', solana: 'price_disagreement' }[mode]);
  if (mode === 'bitcoin') {
    const depth = bitcoinDepth(market);
    if (depth) reasons.push(depth);
  } else if (mode === 'market') {
    const depth = coinMarketDepth(market);
    if (depth) reasons.push(depth);
  } else if (market.liquidityUsd === null || market.volume24hUsd === null) reasons.push('unknown_market_depth');
  else if (market.liquidityUsd < THRESHOLDS.liquidityUsd || market.volume24hUsd < THRESHOLDS.volume24hUsd) reasons.push('thin_market');
  if (primary && daily && (primary.trend !== 'rising' || daily.trend !== 'rising')) reasons.push('weak_trend');
  if (triggerUsd !== null && price.referenceUsd !== null
    && (price.referenceUsd < primary.supportUsd || price.referenceUsd >= triggerUsd
      || triggerUsd - price.referenceUsd > atr * THRESHOLDS.maxDistanceAtr)) reasons.push('poor_entry');
  if (primary && (!atr || !(riskPct > 0 && riskPct <= THRESHOLDS.maxRiskPct) || !(targetUsd > triggerUsd))) reasons.push('wide_risk');
  const status = reasons.length ? 'stand_aside' : 'watch';
  return {
    status, reasons: reasons.map((id) => ({ id, text: id === 'weak_trend' && timeframe !== '4h'
      ? (timeframe === '1d' ? 'The daily trend is not rising.' : 'The selected timeframe and daily trends are not both rising.')
      : LABELS[id] })),
    ...(status === 'watch' && {
      direction: 'long',
      confirmation: { closeAboveUsd: triggerUsd, minVolumeRatio: mode === 'solana' ? THRESHOLDS.confirmationVolumeRatio : null, timeframe },
      invalidationUsd, targetUsd,
      riskPct: round(riskPct), grossRewardToRisk: round((targetUsd - triggerUsd) / riskUsd),
      expiresAt: new Date(Date.parse(primary.closeAt) + 3 * OUTLOOK_TIMEFRAMES[timeframe].ms).toISOString(),
    }),
  };
}

function scenarios(range, priceOnly, timeframe) {
  if (!range) return [];
  const close = OUTLOOK_TIMEFRAMES[timeframe].modifier + ' close';
  return [
    { id: 'upside', levelUsd: range.resistanceUsd, condition: close + ' above', read: priceOnly
      ? 'A close above the range would support an upside break.' : 'A close above the range would support an upside break. Look for stronger volume.' },
    { id: 'range', lowerUsd: range.supportUsd, upperUsd: range.resistanceUsd, condition: 'Stays within the range', read: 'The recent range is still holding. Wait for a break.' },
    { id: 'downside', levelUsd: range.supportUsd, condition: close + ' below', read: 'A close below the range would weaken the outlook and cancel the long setup.' },
  ];
}

async function assessBitcoin(client, format, selectedTimeframe) {
  const now = Date.now();
  const [[intraday, dailyHistory], spot, proxy, clock] = await Promise.all([
    readWindows(selectedTimeframe, (interval) => readCoinHistory(client, ID, BITCOIN_ID, interval, now, CANDLES)),
    readCoinSpot(client, ID, BITCOIN_ID),
    readJupiterPrices(client, [CBBTC_MINT], ID, 'jupiter-cbbtc'),
    readPriceSlot(client),
  ]);
  const outlook = summarizeWindows(selectedTimeframe, intraday, dailyHistory, now, true);
  const { primary, daily } = outlook;
  const proxyData = proxy.data?.get(CBBTC_MINT);
  const jupiter = jupiterPrice(proxyData, clock.data);
  const cgAge = spot.data?.updatedAtMs ? (Date.now() - spot.data.updatedAtMs) / 1_000 : null;
  const cgFresh = cgAge !== null && cgAge >= -10 && cgAge <= BITCOIN_THRESHOLDS.maxPriceAgeSeconds;
  const btcUsd = cgFresh ? spot.data.priceUsd : null;
  const spread = compareNumbers('btcUsdVsCbBtcProxyUsd', {
    'coingecko-btc-spot': btcUsd,
    'jupiter-cbbtc': jupiter.fresh ? jupiter.usd : null,
  }, {
    subject: BITCOIN_ID, tolerancePct: BITCOIN_THRESHOLDS.priceSpreadPct,
    note: 'CoinGecko prices native BTC. Jupiter prices Coinbase Wrapped BTC on Solana as a separate 1:1-backed reference. The wrapper can trade away from BTC.',
  });
  const market = {
    spotUsd: btcUsd, coingeckoUsd: spot.data?.priceUsd ?? null, coingeckoFresh: cgFresh,
    jupiterUsd: jupiter.usd, jupiterFresh: jupiter.fresh, proxyLiquidityUsd: nonnegative(proxyData?.liquidityUsd),
    volume24hUsd: spot.data?.volume24hUsd ?? null, sourceSpreadPct: spread.spreadPct ?? null,
  };
  const tradePlay = setup(outlook, { check: spread, referenceUsd: btcUsd }, market, 'bitcoin', selectedTimeframe);
  const historyReady = Boolean(primary && daily);
  const depth = bitcoinDepth(market);
  const chartFailed = outlook.coverage.some(({ coverage }) => coverage.status === 'failed');
  const status = !primary && !daily && !outlook.chart ? (chartFailed ? 'failed' : 'no_data')
    : !historyReady || spread.agree === null || depth === 'btc_unknown_depth' ? 'partial' : 'complete';
  return {
    status, format, subject: { coinId: BITCOIN_ID, network: 'bitcoin', ...(selectedTimeframe && { timeframe: selectedTimeframe }) },
    summary: {
      token: { coinId: BITCOIN_ID, name: 'Bitcoin', symbol: 'BTC' }, asOf: new Date(now).toISOString(),
      bias: outlook.bias, market, ...outlook.summary, tradePlay,
    },
    signals: [
      signal({
        id: 'outlook-spot-agreement', title: 'Native BTC price compared with the cbBTC reference', core: true,
        severity: spread.agree === null ? 'unknown' : spread.agree ? 'ok' : 'warning',
        value: spread.spreadPct ?? null, threshold: BITCOIN_THRESHOLDS.priceSpreadPct, sources: ['coingecko-btc-spot', 'jupiter-cbbtc', 'solana-slot'],
      }),
      signal({
        id: 'outlook-history', title: 'Recent, consecutive native Bitcoin candles', core: true,
        severity: historyReady ? 'ok' : 'unknown', value: outlook.signalValue,
        threshold: CANDLES, sources: outlook.sources,
      }),
      signal({
        id: 'outlook-market-depth', title: 'BTC trading volume and cbBTC reference liquidity', core: true,
        severity: depth === 'btc_unknown_depth' ? 'unknown' : depth ? 'warning' : 'ok',
        value: { volume24hUsd: market.volume24hUsd, proxyLiquidityUsd: market.proxyLiquidityUsd },
        threshold: { volume24hUsd: BITCOIN_THRESHOLDS.volume24hUsd, proxyLiquidityUsd: BITCOIN_THRESHOLDS.proxyLiquidityUsd },
        sources: ['coingecko-btc-spot', 'jupiter-cbbtc'],
      }),
      signal({
        id: 'outlook-setup', title: 'Conditional trade setup', severity: 'info', value: tradePlay.status,
        sources: [...outlook.sources, 'coingecko-btc-spot', 'jupiter-cbbtc', 'solana-slot'],
      }),
    ],
    checks: [spread],
    coverage: [...outlook.coverage, spot, proxy, clock].map(({ coverage }) => coverage),
    caveats: [
      'Chart and market volume are for native BTC/USD. The Solana cbBTC price is a separately traded reference, and its pool liquidity applies only to the wrapper.',
      'CoinGecko’s native Bitcoin candle history has no volume per candle. A conditional setup uses a price close only. Twenty-four-hour volume is a market-activity check.',
      'The projected target is hypothetical. Reward to risk assumes entry at the trigger and excludes fees and slippage.',
    ],
    details: {
      candles: outlook.candles,
      freshness: { coingeckoPriceAgeSeconds: cgAge === null ? null : Math.max(0, Math.floor(cgAge)), jupiterSlotLag: jupiter.slotLag },
      priceReference: { coinId: BITCOIN_ID, symbol: 'cbBTC', mint: CBBTC_MINT, network: 'solana' },
      thresholds: BITCOIN_THRESHOLDS,
    },
  };
}

async function assessCoinMarket(client, coinId, identity, format, selectedTimeframe) {
  const now = Date.now();
  const [[intraday, dailyHistory], spot, ticker] = await Promise.all([
    readWindows(selectedTimeframe, (interval) => readCoinHistory(client, ID, coinId, interval, now, CANDLES)),
    readCoinSpot(client, ID, coinId),
    readCoinVenues(client, ID, coinId),
  ]);
  const outlook = summarizeWindows(selectedTimeframe, intraday, dailyHistory, now, true);
  const { primary, daily } = outlook;
  const venues = ticker.data ?? [];
  const age = spot.data?.updatedAtMs ? (Date.now() - spot.data.updatedAtMs) / 1_000 : null;
  const fresh = age !== null && age >= -10 && age <= MARKET_THRESHOLDS.maxPriceAgeSeconds;
  const spotUsd = fresh ? spot.data.priceUsd : null;
  const venuePrices = Object.fromEntries(venues.map(({ id, priceUsd }) => [`exchange:${id}`, priceUsd]));
  const options = { subject: coinId, tolerancePct: MARKET_THRESHOLDS.priceSpreadPct };
  const venueCheck = compareNumbers('exchangeSpotPriceUsd', venuePrices, {
    ...options, note: 'Direct USD spot pairs from distinct exchanges, reported through CoinGecko.',
  });
  const aggregateCheck = compareNumbers('marketSpotVsExchangesUsd', {
    'coingecko-market-spot': spotUsd, ...(venues.length === 2 && venuePrices),
  }, {
    ...options, note: 'The aggregate price can incorporate the same venues. It is an additional check against the two exchange observations.',
  });
  const agree = venueCheck.agree === false ? false
    : venueCheck.agree === true && spotUsd !== null ? aggregateCheck.agree : null;
  const historyReady = Boolean(primary && daily);
  const market = { spotUsd, volume24hUsd: spot.data?.volume24hUsd ?? null, venues, sourceSpreadPct: venueCheck.spreadPct ?? null };
  const tradePlay = setup(outlook, { check: { agree }, referenceUsd: spotUsd }, market, 'market', selectedTimeframe);
  const depth = coinMarketDepth(market);
  const chartFailed = outlook.coverage.some(({ coverage }) => coverage.status === 'failed');
  const status = !primary && !daily && !outlook.chart ? (chartFailed ? 'failed' : 'no_data')
    : !historyReady || agree === null || depth === 'market_unknown_volume' ? 'partial' : 'complete';
  const charts = outlook.sources;
  const quotes = ['coingecko-market-spot', 'coingecko-market-tickers'];
  return {
    status, format, subject: { coinId, market: 'aggregated', ...(selectedTimeframe && { timeframe: selectedTimeframe }) },
    summary: {
      token: { coinId, name: identity.data.name, symbol: identity.data.symbol }, asOf: new Date(now).toISOString(),
      bias: outlook.bias, market, ...outlook.summary, tradePlay,
    },
    signals: [
      signal({
        id: 'outlook-spot-agreement', title: 'Fresh USD spot prices across two exchanges', core: true,
        severity: agree === null ? 'unknown' : agree ? 'ok' : 'warning',
        value: venueCheck.spreadPct ?? null, threshold: MARKET_THRESHOLDS.priceSpreadPct, sources: quotes,
      }),
      signal({
        id: 'outlook-history', title: 'Recent, consecutive market candles', core: true,
        severity: historyReady ? 'ok' : 'unknown', value: outlook.signalValue,
        threshold: CANDLES, sources: charts,
      }),
      signal({
        id: 'outlook-market-depth', title: 'Reported 24-hour trading volume', core: true,
        severity: depth === 'market_unknown_volume' ? 'unknown' : depth ? 'warning' : 'ok',
        value: market.volume24hUsd, threshold: MARKET_THRESHOLDS.volume24hUsd, sources: ['coingecko-market-spot'],
      }),
      signal({
        id: 'outlook-setup', title: 'Conditional trade setup', severity: 'info', value: tradePlay.status, sources: [...charts, ...quotes],
      }),
    ],
    checks: [venueCheck, agree === null ? { ...aggregateCheck, agree: null } : aggregateCheck],
    coverage: [identity, ...outlook.coverage, spot, ticker].map(({ coverage }) => coverage),
    caveats: [
      'Market candles and the spot price are for the selected CoinGecko coin ID. The independent exchange observations share CoinGecko’s delivery pipeline.',
      'CoinGecko market candles have no volume per candle. A conditional setup uses a price close, with reported daily volume as a separate market-activity check.',
      'Reward to risk assumes entry at the trigger and excludes fees, slippage, and price impact.',
    ],
    details: {
      candles: outlook.candles,
      freshness: { coingeckoPriceAgeSeconds: age === null ? null : Math.max(0, Math.floor(age)) },
      thresholds: MARKET_THRESHOLDS,
    },
  };
}

function unavailableMarketTimeframe(subject, format, identity) {
  const text = LABELS.unavailable_timeframe;
  const source = subject.network === 'bitcoin' ? 'coingecko-btc-15m' : 'coingecko-market-15m';
  return {
    status: 'no_data', subject, format,
    summary: { token: identity?.data ?? { name: 'Bitcoin', symbol: 'BTC' }, timeframe: subject.timeframe,
      tradePlay: { status: 'stand_aside', reasons: [{ id: 'unavailable_timeframe', text }] } },
    signals: [signal({ id: 'outlook-history', severity: 'unknown', title: text, core: true, sources: [source] })],
    coverage: [identity?.coverage, skipped({ id: source, provider: 'coingecko' }, 'unsupported_timeframe').coverage].filter(Boolean),
  };
}

async function assess({ coinId, tokenAddress, format, selectedTimeframe }, client) {
  const identity = coinId ? await resolveCoin(client, coinId) : null;
  const address = tokenAddress ?? identity?.data?.tokenAddress;
  const subject = {
    ...(coinId && { coinId }), ...(address && { tokenAddress: address }),
    ...(selectedTimeframe && { timeframe: selectedTimeframe }),
  };
  if (!address && identity?.data) {
    if (selectedTimeframe === '15m') return unavailableMarketTimeframe({ ...subject, market: 'aggregated' }, format, identity);
    return assessCoinMarket(client, coinId, identity, format, selectedTimeframe);
  }
  if (!address) {
    const price = spotCheck({ tokenAddress: null, now: Date.now() });
    const failed = identity.coverage.status === 'failed';
    const reason = failed ? 'identity_unavailable' : 'unsupported_coin';
    return {
      status: failed ? 'failed' : 'no_data', subject, format,
      summary: { tradePlay: { status: 'stand_aside', reasons: [{ id: reason, text: LABELS[reason] }] } },
      signals: [signal({ id: 'outlook-identity', severity: 'unknown', title: LABELS[reason], core: true, sources: ['coingecko-coin'] })],
      checks: [price.check], coverage: [identity.coverage],
    };
  }

  const now = Date.now();
  const [pool, cg, jup, clock] = await Promise.all([
    readPool(client, address, now, selectedTimeframe),
    readCoinGeckoPrice(client, address, ID),
    readJupiterPrices(client, [address], ID),
    readPriceSlot(client),
  ]);
  const priceTime = Date.now();
  const pinned = Boolean(pool.data);
  const marketPool = pool.data?.pool;
  const source = pinned ? {
    ...candleSource({ poolAddress: marketPool.address }), priceToken: address, pair: pool.data.pair,
  } : candleSource({ tokenAddress: address });
  const [[primaryHistory, dailyHistory], minute] = await Promise.all([
    readWindows(selectedTimeframe, (interval) => readHistory(client, address, source, interval, now)),
    !freshTrade(cg.data, priceTime) && (pool.data || cg.data) ? readMinuteClose(client, address, source, priceTime) : null,
  ]);
  const price = spotCheck({ tokenAddress: address, cg: cg.data, minute: minute?.data, jup: jup.data?.get(address), slot: clock.data, now: priceTime });
  const market = {
    liquidityUsd: nonnegative(pinned ? marketPool.liquidityUsd : cg.data?.reserveUsd),
    volume24hUsd: nonnegative(pinned ? marketPool.volume24hUsd : cg.data?.volume24hUsd),
  };
  const outlook = summarizeWindows(selectedTimeframe, primaryHistory, dailyHistory, now);
  const { primary, daily } = outlook;
  const primaryScope = primaryHistory.data?.scope;
  const dailyScope = dailyHistory.data?.scope;
  const samePair = primary && daily
    ? primaryScope.baseTokenAddress === dailyScope.baseTokenAddress && primaryScope.quoteTokenAddress === dailyScope.quoteTokenAddress
    : null;
  const tradePlay = setup({ primary, daily, samePair, pinned }, price, market, 'solana', selectedTimeframe);
  const coverage = [identity, pool, ...outlook.coverage, cg, minute, jup, clock].filter(Boolean).map(({ coverage }) => coverage);
  const signals = [
    signal({
      id: 'outlook-spot-agreement', title: 'Fresh USD prices across sources', core: true,
      severity: price.check.agree === null ? 'unknown' : price.check.agree ? 'ok' : 'warning',
      value: price.check.spreadPct ?? null, threshold: THRESHOLDS.priceSpreadPct,
      sources: [price.cgSource, 'jupiter-price', 'solana-slot'],
    }),
    signal({
      id: 'outlook-history', title: 'Recent, consecutive candles from the same pair', core: true,
      severity: samePair === null || !pinned ? 'unknown' : samePair ? 'ok' : 'warning',
      value: { ...outlook.signalValue, samePair, pinned }, threshold: CANDLES,
      sources: ['coingecko-outlook-pool', ...outlook.sources],
    }),
    signal({
      id: 'outlook-market-depth', title: 'Reported liquidity and daily trading volume', core: true,
      severity: market.liquidityUsd === null || market.volume24hUsd === null ? 'unknown'
        : tradePlay.reasons.some(({ id }) => id === 'thin_market') ? 'warning' : 'ok',
      value: market, threshold: { liquidityUsd: THRESHOLDS.liquidityUsd, volume24hUsd: THRESHOLDS.volume24hUsd },
      sources: [pinned ? 'coingecko-outlook-pool' : 'coingecko-price'],
    }),
    signal({
      id: 'outlook-setup', title: 'Conditional trade setup', severity: 'info',
      value: tradePlay.status, sources: [...new Set(['coingecko-outlook-pool', ...outlook.sources, price.cgSource, 'jupiter-price', 'solana-slot'])],
    }),
  ];
  const chartError = outlook.coverage.some(({ coverage }) => coverage.status === 'failed');
  const bias = samePair === true ? outlook.bias : 'unknown';
  const status = !primary && !daily && !outlook.chart ? (chartError ? 'failed' : 'no_data')
    : !pinned || samePair !== true || price.check.agree === null || market.liquidityUsd === null || market.volume24hUsd === null ? 'partial' : 'complete';
  return {
    status, subject, format, signals, coverage, checks: [price.check],
    summary: {
      token: identity?.data ?? { tokenAddress: address },
      asOf: new Date(now).toISOString(),
      bias,
      pool: marketPool ?? null,
      market: { ...market, ...price.prices, spotUsd: price.referenceUsd, sourceSpreadPct: price.check.spreadPct ?? null },
      ...outlook.summary, tradePlay,
    },
    caveats: [
      'Short windows favor established pools with sustained swaps and sufficient market depth. Trend and levels require 50 consecutive closed candles. If no pool is verified, the outlook uses available token charts and withholds the setup. Gaps are left unfilled.',
      'The setup refers to the levels in this snapshot. A later run can calculate different levels. Reward to risk assumes an entry at the trigger and excludes fees, slippage, and price impact.',
      'Pool liquidity and volume are proxies for market depth. Actual fills can differ.',
    ],
    details: {
      candleScopes: {
        fourHour: !selectedTimeframe || selectedTimeframe === '4h' ? primaryScope ?? null : null,
        daily: dailyScope ?? null,
        ...(selectedTimeframe && { selected: primaryScope ?? null }),
      },
      candles: outlook.candles,
      freshness: { coingeckoTradeAgeSeconds: price.coingeckoTradeAgeSeconds, coingeckoMinuteCloseAt: minute?.data?.closeAt ?? null, jupiterSlotLag: price.jupiterSlotLag },
      thresholds: THRESHOLDS,
    },
  };
}

export const MARKET_OUTLOOK = {
  id: ID,
  name: 'Market Outlook',
  kind: 'playbook',
  playbookVersion: 1,
  provider: 'cryptonode',
  description: 'Get the trend, key levels, and a conditional trade setup for a CoinGecko-listed coin or Solana mint. Defaults to 4h and daily. Choose 15m (Solana), 1h, 4h, or 1d.',
  tags: ['playbook', 'solana', 'bitcoin', 'btc', 'coingecko', 'jupiter', 'market outlook', 'technical analysis', 'trading play', 'support', 'resistance', 'breakout'],
  endpoint: 'POST /v1/runs',
  sourceProviders: ['coingecko', 'jupiter', 'solana'],
  requiredSourceProviders: ['coingecko'],
  sourceSelection: true,
  maxProviderCalls: 8,
  estimateProviderCalls: (args) => args.coinId === BITCOIN_ID ? 5 : Object.hasOwn(args, 'coinId') ? 8 : 7,
  required: [],
  input: { tokenAddress: 'Solana mint (one of tokenAddress or coinId)', coinId: 'Exact CoinGecko coin ID, such as bonk, bitcoin, or dogecoin', timeframe: 'Optional chart window: 15m (Solana), 1h, 4h, or 1d. Defaults to 4h with daily context.', format: 'compact (default) or full' },
  examples: [{ coinId: 'bonk' }, { coinId: BITCOIN_ID }, { coinId: 'dogecoin' }, { coinId: 'jupiter-exchange-solana', timeframe: '15m' }],
  inputSchema: {
    type: 'object',
    properties: {
      tokenAddress: { type: 'string', pattern: '^[1-9A-HJ-NP-Za-km-z]{32,44}$' },
      coinId: { type: 'string', pattern: COIN_ID.source, description: 'Exact CoinGecko ID, for example bitcoin, ethereum, dogecoin, or bonk. A ticker alone can refer to several coins.' },
      timeframe: { type: 'string', enum: Object.keys(OUTLOOK_TIMEFRAMES), description: 'Primary candle interval. Daily context is included. Omit for the default 4h and daily view. 15m requires a Solana token with on-chain history.' },
      format: FORMAT_SCHEMA,
    },
    oneOf: [{ required: ['tokenAddress'] }, { required: ['coinId'] }],
    additionalProperties: false,
  },
  composes: ['cg.onchain.token_pools', 'cn.solana.candles', 'cg.onchain.token_price', 'jup.price'],
  providerRequirements: () => ({ mode: 'all', providers: ['coingecko'] }),
  prepare(input) {
    ensureKeys(input, ['tokenAddress', 'coinId', 'format', 'timeframe']);
    const hasMint = Object.hasOwn(input, 'tokenAddress');
    const hasCoinId = Object.hasOwn(input, 'coinId');
    if (hasMint === hasCoinId) throw invalid('Provide exactly one tokenAddress or coinId.');
    const tokenAddress = hasMint ? solanaMint(input.tokenAddress) : null;
    const coinId = hasCoinId ? input.coinId : null;
    if (hasCoinId && (typeof coinId !== 'string' || !COIN_ID.test(coinId))) throw invalid('coinId must be an exact CoinGecko ID.');
    const selectedTimeframe = input.timeframe;
    if (Object.hasOwn(input, 'timeframe') && (typeof selectedTimeframe !== 'string' || !Object.hasOwn(OUTLOOK_TIMEFRAMES, selectedTimeframe))) {
      throw invalid('timeframe must be 15m, 1h, 4h, or 1d.');
    }
    const format = readFormat(input.format);
    return async (client) => {
      const result = coinId !== BITCOIN_ID
        ? await assess({ tokenAddress, coinId, format, selectedTimeframe }, client)
        : selectedTimeframe === '15m'
          ? unavailableMarketTimeframe({ coinId, network: 'bitcoin', timeframe: selectedTimeframe }, format)
          : await assessBitcoin(client, format, selectedTimeframe);
      return playbookResult(MARKET_OUTLOOK, result);
    };
  },
};
