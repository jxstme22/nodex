import { CandlestickSeries, ColorType, createChart, CrosshairMode, LineStyle } from 'lightweight-charts';
import { compactDecimal } from './mcp-app-numbers.mjs';

const smallPrice = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 6 });
const preciseUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const candleTime = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
});
const LABEL_STYLE = {
  target: ['--chart-up', LineStyle.Solid],
  trigger: ['--chart-trigger', LineStyle.Dashed],
  invalidation: ['--chart-down', LineStyle.Dotted],
  support: ['--chart-trigger', LineStyle.Solid],
  resistance: ['--warn', LineStyle.Dashed],
};

export function outlookUsd(value) {
  if (!Number.isFinite(value)) return null;
  return value !== 0 && Math.abs(value) < 1 ? compactDecimal(smallPrice.format(value)) : preciseUsd.format(value || 0);
}

export function outlookCandleTime(time) {
  return candleTime.format(time * 1_000) + ' UTC';
}

export function outlookChartPrices(candles) {
  const observed = candles.filter(({ close }) => Number.isFinite(close));
  const reference = observed.at(-1).close;
  const span = Math.max(...observed.map(({ high }) => high)) - Math.min(...observed.map(({ low }) => low));
  // Keep adjacent ticks distinct on quiet markets without showing excess digits at normal zoom.
  const axisPrecision = Math.max(0, 1 - Math.floor(Math.log10(span || reference * 1e-4)));
  const display = new Intl.NumberFormat('en-US', { maximumFractionDigits: Math.min(15, Math.max(2, axisPrecision + 1)) });
  const significantDecimals = Math.min(12, Math.max(4, axisPrecision + Math.floor(Math.log10(reference)) + 1));
  const tiny = new Intl.NumberFormat('en-US', { maximumSignificantDigits: significantDecimals + 1 });
  const format = (price) => compactDecimal(Math.abs(price) < 1e-9 ? tiny.format(price) : display.format(price));
  const minMove = 10 ** -Math.max(axisPrecision + 2, 3 - Math.floor(Math.log10(reference)));
  return { format, minMove };
}

function chartTheme(container) {
  const css = getComputedStyle(container);
  const token = (name) => css.getPropertyValue(name).trim();
  const layout = {
    background: { type: ColorType.Solid, color: token('--panel') },
    textColor: token('--soft'), fontFamily: css.fontFamily, fontSize: 11,
    attributionLogo: false,
  };
  return {
    chart: {
      layout,
      grid: { vertLines: { visible: false }, horzLines: { color: token('--chart-grid') } },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false },
      crosshair: {
        mode: CrosshairMode.Magnet,
        vertLine: { color: token('--chart-hair'), labelVisible: false, style: LineStyle.Dotted },
        horzLine: { visible: false, labelVisible: false },
      },
    },
    candles: {
      upColor: token('--chart-up'), downColor: token('--chart-down'),
      wickUpColor: token('--chart-up'), wickDownColor: token('--chart-down'),
      borderVisible: false,
    },
    lineOptions(level) {
      const [variable, lineStyle] = LABEL_STYLE[level.kind];
      // The legend under the chart names each level and its price. Titles and axis labels on the
      // lines overlap when levels are close together, so the lines carry neither.
      return {
        price: level.price, title: '', color: token(variable), lineStyle,
        lineWidth: 1, axisLabelVisible: false,
      };
    },
  };
}

export function mountOutlookChart(container, { timeframe, candles, levels }, onCandle) {
  const theme = chartTheme(container);
  const chart = createChart(container, {
    ...theme.chart,
    autoSize: true,
    handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: { time: true, price: false } },
    rightPriceScale: { ...theme.chart.rightPriceScale, scaleMargins: { top: 0.10, bottom: 0.10 } },
    timeScale: {
      ...theme.chart.timeScale, timeVisible: timeframe !== '1d', secondsVisible: false,
      fixLeftEdge: true, fixRightEdge: true, lockVisibleTimeRangeOnResize: true,
    },
  });
  const lastObserved = candles.findLast(({ close }) => Number.isFinite(close));
  const { format, minMove } = outlookChartPrices(candles);
  const prices = levels.map(({ price }) => price);
  const series = chart.addSeries(CandlestickSeries, {
    ...theme.candles,
    // The readout already shows the close. Leave the axis clear when it is near a tick.
    priceLineVisible: false, lastValueVisible: false,
    priceFormat: { type: 'custom', minMove, base: 1 / minMove, formatter: format },
    autoscaleInfoProvider: (original) => {
      const info = original();
      if (!info?.priceRange || prices.length === 0) return info;
      const { minValue, maxValue } = info.priceRange;
      const padding = (maxValue - minValue) * 0.2;
      const nearby = prices.filter((price) => price >= minValue - padding && price <= maxValue + padding);
      return {
        ...info,
        priceRange: {
          minValue: Math.min(minValue, ...nearby),
          maxValue: Math.max(maxValue, ...nearby),
        },
      };
    },
  });
  series.setData(candles);
  const lines = levels.map((level) => series.createPriceLine(theme.lineOptions(level)));
  const timeScale = chart.timeScale();
  let selected = lastObserved;
  const select = (bar) => {
    if (bar.time === selected.time) return;
    selected = bar;
    onCandle(bar);
  };
  const reset = () => {
    timeScale.fitContent();
    chart.clearCrosshairPosition();
    select(lastObserved);
  };
  reset();
  chart.subscribeCrosshairMove(({ seriesData, time }) => {
    select(seriesData.get(series) ?? (typeof time === 'number' ? { time } : lastObserved));
  });
  function onKey(event) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const index = candles.findIndex(({ time }) => time === selected.time);
    const bar = candles[index + (event.key === 'ArrowLeft' ? -1 : 1)];
    if (!bar) return;
    // A blank interval can be inspected without drawing a crosshair at an invented price.
    if (Number.isFinite(bar.close)) chart.setCrosshairPosition(bar.close, bar.time, series);
    else chart.clearCrosshairPosition();
    select(bar);
  }
  container.addEventListener('keydown', onKey);

  return {
    reset,
    updateTheme() {
      const next = chartTheme(container);
      chart.applyOptions(next.chart);
      series.applyOptions(next.candles);
      lines.forEach((line, index) => line.applyOptions(next.lineOptions(levels[index])));
    },
    remove() {
      container.removeEventListener('keydown', onKey);
      chart.remove();
    },
  };
}
