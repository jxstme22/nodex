import assert from 'node:assert/strict';
import test from 'node:test';
import { cardModel } from '../src/mcp-app-card.mjs';
import { prepareTool } from '../src/registry.mjs';
import { createSandbox, SANDBOX_WORLD } from '../src/sandbox.mjs';

const ID = 'pb.solana.market_outlook';
const BONK = SANDBOX_WORLD.tokens.find(({ symbol }) => symbol === 'Bonk').mint;
const RUG = SANDBOX_WORLD.tokens.find(({ symbol }) => symbol === 'RUGME').mint;

test('Market Outlook accepts one exact CoinGecko ID or a valid Solana mint', () => {
  assert.equal(prepareTool(ID, { coinId: 'bonk' }).maxProviderCalls, 8);
  assert.equal(prepareTool(ID, { tokenAddress: BONK }).maxProviderCalls, 7);
  assert.equal(prepareTool(ID, { coinId: 'bitcoin' }).maxProviderCalls, 5);
  for (const args of [{}, { coinId: null }, { coinId: '../bonk' }, { tokenAddress: 'A'.repeat(32) }, { tokenAddress: BONK, coinId: 'bonk' }]) {
    assert.throws(() => prepareTool(ID, args), { status: 400 });
  }
  for (const timeframe of ['5m', '15M', 'toString', null, 15]) {
    assert.throws(() => prepareTool(ID, { coinId: 'bonk', timeframe }), /timeframe must be 15m, 1h, 4h, or 1d/);
  }
});

test('Market Outlook uses the selected interval and reuses the daily read for 1d', async () => {
  for (const [timeframe, ms] of Object.entries({ '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 })) {
    const client = createSandbox().clientForRun();
    const result = await prepareTool(ID, { tokenAddress: BONK, timeframe, format: 'full' }).run(client);
    const { coverage, details, subject, summary } = result.data;
    assert.equal(result.status, 'complete');
    assert.equal(subject.timeframe, timeframe);
    assert.equal(summary.chart.timeframe, timeframe);
    assert.equal(Date.parse(summary.chart.candles[1].startAt) - Date.parse(summary.chart.candles[0].startAt), ms);
    assert.equal(coverage.filter(({ id }) => ['coingecko-15m', 'coingecko-1h', 'coingecko-4h', 'coingecko-1d'].includes(id)).length, timeframe === '1d' ? 1 : 2);
    assert.equal(details.candles.selected.length, 50);
    assert.equal(summary.tradePlay.confirmation.timeframe, timeframe);
    assert.equal(Date.parse(summary.tradePlay.expiresAt) - Date.parse(summary.selectedWindow.closeAt), 3 * ms);
  }
});

test('JUP 15m favors sustained swaps among established pools with sufficient depth', async () => {
  const { arguments: args } = SANDBOX_WORLD.jupTimeframeExample;
  const client = createSandbox().clientForRun();
  const upstream = client.get;
  client.get = async (path, query) => {
    const result = await upstream(path, query);
    if (path.endsWith('/pools')) {
      const [active] = result.data.data;
      const pool = (address, reserve_in_usd, m15, buys) => {
        const row = structuredClone(active);
        Object.assign(row.attributes, { address, reserve_in_usd, transactions: { h6: { buys, sells: 10 } } });
        row.attributes.volume_usd.m15 = m15;
        return row;
      };
      active.attributes.transactions = { h6: { buys: 2_000, sells: 1_000 } };
      result.data.data.unshift(pool(BONK, '1325000', '50000', 100), pool(RUG, '120000', '0', 4_000),
        pool('So11111111111111111111111111111111111111112', '30000', '1000', 6_000));
    }
    if (path.includes('/ohlcv/')) assert.ok(![BONK, RUG, 'So11111111111111111111111111111111111111112'].some((address) => path.includes(`/pools/${address}/`)));
    return result;
  };
  const result = await prepareTool(ID, args).run(client);
  assert.equal(result.data.status, 'complete');
  assert.equal(result.data.summary.chart.candles.length, 24);
});

test('JUP 15m shows real candles in a fixed recent window and withholds levels across gaps', async () => {
  const { arguments: args } = SANDBOX_WORLD.jupTimeframeExample;
  const client = createSandbox().clientForRun();
  const upstream = client.get;
  client.get = async (path, query) => {
    const result = await upstream(path, query);
    if (path.endsWith('/ohlcv/minute') && query.aggregate === 15) {
      const candles = result.data.data.attributes.ohlcv_list;
      const latestClosed = candles.find(([start]) => start === query.before_timestamp - 899);
      assert.ok(latestClosed, 'the upstream request ends at the latest closed interval');
      latestClosed[5] = 0;
      candles.splice(7, 1);
    }
    return result;
  };
  const result = await prepareTool(ID, args).run(client);
  const { data } = result;
  assert.equal(data.status, 'partial');
  assert.equal(data.summary.tradePlay.status, 'stand_aside');
  assert.ok(data.summary.tradePlay.reasons.some(({ id }) => id === 'missing_history'));
  assert.equal(data.summary.selectedWindow, null);
  assert.equal(data.summary.chart.candles.length, 22);
  assert.deepEqual(data.summary.scenarios, []);
  const view = cardModel({ structuredContent: result }).view;
  assert.equal(view.caption, 'JUP · 15 minutes');
  const { chart } = view.sections[0];
  assert.equal(chart.candles.length, 24);
  assert.equal(chart.observedCount, 22);
  assert.equal(chart.candles.filter((row) => !Object.hasOwn(row, 'close')).length, 2);
  assert.equal(chart.candles.at(-1).close, undefined);
  assert.ok(chart.candles.every((candle, i) => i === 0 || candle.time - chart.candles[i - 1].time === 900));
  assert.deepEqual(chart.levels, []);
});

test('Market Outlook withholds a chart for conflicting timestamps or a mismatched pool pair', async (t) => {
  for (const [name, mutate] of [
    ['conflicting candle', (body) => {
      const rows = body.data.attributes.ohlcv_list;
      const [time, open, high, low, close, volume] = rows[5];
      rows.push([time, open, high, low, close, volume + 1]);
    }],
    ['wrong quote asset', (body) => { body.meta.quote.address = BONK; }],
  ]) {
    await t.test(name, async () => {
      const { arguments: args } = SANDBOX_WORLD.jupTimeframeExample;
      const client = createSandbox().clientForRun();
      const upstream = client.get;
      client.get = async (path, query) => {
        const result = await upstream(path, query);
        if (path.endsWith('/ohlcv/minute') && query.aggregate === 15) mutate(result.data);
        return result;
      };
      const { data } = await prepareTool(ID, args).run(client);
      assert.equal(data.summary.chart, undefined);
      assert.equal(data.summary.tradePlay.status, 'stand_aside');
      assert.ok(data.summary.tradePlay.reasons.some(({ id }) => id === 'missing_history'));
    });
  }
});

test('Native and aggregate markets use hourly CoinGecko candles and report unavailable 15m', async () => {
  const client = createSandbox().clientForRun();
  for (const coinId of ['bitcoin', 'dogecoin']) {
    const hourly = await prepareTool(ID, { coinId, timeframe: '1h' }).run(client);
    assert.equal(hourly.status, 'complete');
    assert.equal(hourly.data.summary.chart.timeframe, '1h');
    const missing = await prepareTool(ID, { coinId, timeframe: '15m' }).run(client);
    assert.equal(missing.status, 'no_data');
    assert.equal(missing.data.summary.tradePlay.reasons[0].id, 'unavailable_timeframe');
    assert.equal(missing.data.summary.chart, undefined);
  }
});

test('Market Outlook pins both complete candle series to a mature pool and validates setup geometry', async () => {
  const client = createSandbox().clientForRun();
  const upstream = client.get;
  const chartRequests = [];
  client.get = async (path, query) => {
    const result = await upstream(path, query);
    if (path.endsWith('/pools')) {
      const [established] = result.data.data;
      const newPool = structuredClone(established);
      newPool.attributes.address = BONK;
      newPool.attributes.pool_created_at = new Date().toISOString();
      result.data.data.unshift(newPool);
    }
    if (path.includes('/ohlcv/')) chartRequests.push({ path, query });
    return result;
  };
  const result = await prepareTool(ID, { coinId: 'bonk', format: 'full' }).run(client);
  const { summary, details, checks } = result.data;
  assert.equal(result.status, 'complete');
  assert.equal(summary.token.tokenAddress, BONK);
  assert.equal(summary.bias, 'rising');
  assert.equal(checks[0].agree, true);
  assert.notEqual(summary.pool.address, BONK);
  assert.equal(chartRequests.length, 2);
  for (const { path, query } of chartRequests) {
    assert.ok(path.includes(`/pools/${summary.pool.address}/ohlcv/`));
    assert.equal(query.token, BONK);
    assert.equal(query.include_empty_intervals, false);
  }
  for (const interval of ['fourHour', 'daily']) {
    assert.equal(details.candles[interval].length, 50);
    assert.ok(Date.parse(details.candles[interval][0].endAt) <= Date.parse(summary.asOf));
  }
  const play = summary.tradePlay;
  assert.equal(play.status, 'watch');
  assert.ok(play.targetUsd > play.confirmation.closeAboveUsd);
  assert.ok(play.confirmation.closeAboveUsd > play.invalidationUsd);
  assert.ok(play.invalidationUsd > 0);
  assert.equal(play.grossRewardToRisk, 2);
  assert.equal(summary.scenarios.length, 3);
  assert.equal(summary.chart.timeframe, '4h');
  assert.equal(summary.chart.candles.length, 24);
  assert.equal(summary.chart.candles[0].startAt, details.candles.fourHour[23].startAt);
  assert.equal(summary.chart.candles.at(-1).close, details.candles.fourHour[0].close);
  const { sections } = cardModel({ structuredContent: result }).view;
  const { chart } = sections[0];
  assert.equal(chart.candles.length, 24);
  assert.deepEqual(chart.levels.map(({ label }) => label), ['Target', 'Trigger', 'Invalidation']);
  assert.deepEqual(chart.levels.map(({ price }) => price), [play.targetUsd, play.confirmation.closeAboveUsd, play.invalidationUsd]);
  assert.equal(chart.candles.at(-1).time, Date.parse(summary.chart.candles.at(-1).startAt) / 1_000);
  assert.equal(chart.candles.at(-1).close, summary.chart.candles.at(-1).close);
  assert.equal(sections[1].title, 'Trading play');

  // Older full receipts can reuse the candle evidence, while older compact ones keep the original layout.
  const old = structuredClone(result);
  delete old.data.summary.chart;
  assert.deepEqual(cardModel({ structuredContent: old }).view.sections[0].chart, chart);
  delete old.data.details;
  assert.equal(cardModel({ structuredContent: old }).view.sections[0].title, 'Trading play');
});

test('Market Outlook verifies a recent minute close when CoinGecko spot is undated', async () => {
  const client = createSandbox().clientForRun();
  const upstream = client.get;
  client.get = async (path, query) => {
    const result = await upstream(path, query);
    if (path.includes('/token_price/')) delete result.data.data.attributes.last_trade_timestamp;
    return result;
  };
  const { data } = await prepareTool(ID, { tokenAddress: BONK, format: 'full' }).run(client);
  assert.equal(data.checks[0].agree, true);
  assert.ok(data.checks[0].values['coingecko-minute'] > 0);
  assert.ok(data.details.freshness.coingeckoMinuteCloseAt);
  assert.equal(data.summary.market.coingeckoFresh, false);
  assert.equal(data.summary.tradePlay.status, 'watch');
});

test('Market Outlook withholds actionable levels when the price, history, or pool fails a check', async (t) => {
  const cases = [
    ['stale Jupiter price', 'unverified_price', null, 'partial', (client) => {
      const get = client.jupiter.getPrices;
      client.jupiter.getPrices = async (...args) => {
        const result = await get(...args);
        result.data.prices[0].blockId -= 10_000;
        return result;
      };
    }],
    ['sources disagree', 'price_disagreement', false, 'complete', (client) => {
      const get = client.jupiter.getPrices;
      client.jupiter.getPrices = async (...args) => {
        const result = await get(...args);
        result.data.prices[0].usdPrice *= 1.1;
        return result;
      };
    }],
    ['gapped history', 'missing_history', true, 'partial', (client) => {
      const get = client.get;
      client.get = async (path, query) => {
        const result = await get(path, query);
        if (path.endsWith('/ohlcv/day')) result.data.data.attributes.ohlcv_list.splice(5, 1);
        return result;
      };
    }],
    ['thin pool', 'thin_market', true, 'complete', (client) => {
      const get = client.get;
      client.get = async (path, query) => {
        const result = await get(path, query);
        if (path.endsWith('/pools')) result.data.data[0].attributes.reserve_in_usd = '1900';
        return result;
      };
    }],
  ];
  for (const [name, reason, agree, status, adjust] of cases) {
    await t.test(name, async () => {
      const client = createSandbox().clientForRun();
      adjust(client);
      const result = await prepareTool(ID, { tokenAddress: BONK }).run(client);
      const { data } = result;
      assert.equal(data.status, status);
      assert.equal(data.checks[0].agree, agree);
      assert.equal(data.summary.tradePlay.status, 'stand_aside');
      assert.ok(data.summary.tradePlay.reasons.some(({ id }) => id === reason));
      assert.ok(!Object.hasOwn(data.summary.tradePlay, 'targetUsd'));
      const { sections } = cardModel({ structuredContent: result }).view;
      assert.ok(!sections.some(({ title }) => title === 'Trading play'));
      assert.deepEqual(sections[0].chart.levels.map(({ label }) => label), ['Resistance', 'Support']);
    });
  }
});

test('Bitcoin outlook uses native candles and a distinct wrapped-price comparison', async () => {
  const client = createSandbox().clientForRun();
  const result = await prepareTool(ID, { coinId: 'bitcoin', format: 'full' }).run(client);
  const { status, subject, summary, checks, details } = result.data;
  assert.equal(status, 'complete');
  assert.deepEqual(subject, { coinId: 'bitcoin', network: 'bitcoin' });
  assert.equal(summary.token.symbol, 'BTC');
  assert.equal(summary.chart.candles.length, 24);
  assert.equal(summary.chart.candles.at(-1).close, 48_479.82);
  assert.equal(summary.market.spotUsd, 48_198);
  assert.equal(summary.daily.trend, 'falling');
  assert.equal(summary.fourHour.relativeVolumeRatio, null);
  assert.equal(checks[0].field, 'btcUsdVsCbBtcProxyUsd');
  assert.equal(checks[0].agree, true);
  assert.notEqual(checks[0].values['jupiter-cbbtc'], summary.market.spotUsd);
  assert.equal(details.candles.fourHour.length, 50);
  assert.ok(!Object.hasOwn(details.candles.fourHour[0], 'volume'));
  assert.equal(details.priceReference.symbol, 'cbBTC');
  const model = cardModel({ structuredContent: result });
  assert.equal(model.grade.label, 'Stand aside');
  assert.deepEqual(model.view.sections[0].chart.levels.map(({ price }) => price), [50_990.43, 45_874.88]);
});

test('Bitcoin withholds the setup when the proxy is stale or the candle window is missing a close', async () => {
  const client = createSandbox().clientForRun();
  const get = client.get;
  const jupiter = client.jupiter.getPrices;
  client.get = async (path, query) => {
    const result = await get(path, query);
    if (path.endsWith('/ohlc') && query.interval === 'daily') result.data.splice(10, 1);
    return result;
  };
  client.jupiter.getPrices = async (...args) => {
    const result = await jupiter(...args);
    result.data.prices[0].blockId -= 10_000;
    return result;
  };
  const { data } = await prepareTool(ID, { coinId: 'bitcoin' }).run(client);
  assert.equal(data.status, 'partial');
  assert.equal(data.checks[0].agree, null);
  assert.equal(data.summary.daily, null);
  assert.equal(data.summary.tradePlay.status, 'stand_aside');
  assert.ok(data.summary.chart);
});

test('a CoinGecko coin without a Solana mint gets native market candles and two distinct USD venue prices', async () => {
  const client = createSandbox().clientForRun();
  const result = await prepareTool(ID, { coinId: 'dogecoin' }).run(client);
  const { data } = result;
  assert.equal(data.status, 'complete');
  assert.deepEqual(data.subject, { coinId: 'dogecoin', market: 'aggregated' });
  assert.equal(data.summary.chart.candles.length, 24);
  assert.equal(data.coverage.length, 5);
  assert.deepEqual(data.checks.map(({ agree }) => agree), [true, true]);
  assert.equal(data.checks[0].field, 'exchangeSpotPriceUsd');
  assert.equal(Object.keys(data.checks[0].values).length, 2);
  const { view } = cardModel({ structuredContent: result });
  assert.equal(view.caption, 'DOGE · 4 hours');
  assert.ok(view.sections.find(({ title }) => title === 'Price checks').entries.some(([label]) => label === 'Coinbase'));
});

test('duplicate, stale, and non-USD quotes cannot supply the second venue', async () => {
  const client = createSandbox().clientForRun();
  const get = client.get;
  client.get = async (path, query) => {
    const result = await get(path, query);
    if (path.endsWith('/tickers')) {
      const [first, second] = result.data.tickers;
      result.data.tickers = [
        first,
        { ...first, last: first.last * 1.005 },
        { ...second, target: 'USDT' },
        { ...second, last_traded_at: '2000-01-01T12:00:00.000Z' },
        { ...second, coin_id: 'different-coin' },
      ];
    }
    return result;
  };
  const { data } = await prepareTool(ID, { coinId: 'dogecoin' }).run(client);
  assert.equal(data.status, 'partial');
  assert.equal(data.summary.market.venues.length, 1);
  assert.ok(data.summary.chart);
  assert.deepEqual(data.checks.map(({ agree }) => agree), [null, null]);
  assert.equal(data.summary.tradePlay.status, 'stand_aside');
  assert.ok(data.summary.tradePlay.reasons.some(({ id }) => id === 'market_price_unverified'));
});

test('no usable history or unsupported ID returns no data', async () => {
  const client = createSandbox().clientForRun();
  for (const [args, reason] of [[{ tokenAddress: RUG }, 'missing_history'], [{ coinId: 'litecoin' }, 'unsupported_coin']]) {
    const { data } = await prepareTool(ID, args).run(client);
    assert.equal(data.status, 'no_data');
    assert.equal(data.summary.tradePlay.status, 'stand_aside');
    assert.ok(data.summary.tradePlay.reasons.some(({ id }) => id === reason));
    assert.equal(data.summary.chart, undefined);
  }
});
