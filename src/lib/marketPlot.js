import {
  CandlestickSeries, HistogramSeries, LineSeries, createChart, createSeriesMarkers,
  createTextWatermark, CrosshairMode, LineStyle,
} from 'lightweight-charts'
import { tradeConnectors } from './candles'

const green = '#6cd3a4', red = '#ef858b', orange = '#ffae62'
export const colors = {
  ema20: '#f9c068', ema50: '#74bcff', ema100: '#d89df9', bands: '#89cdcd',
  rsi: '#ca9cfb', macd: '#74bcff', adx: '#f4c471',
  BUY: green, SELL: red, EXIT: orange, HOLD: '#babdcc', SKIP: '#8bb8e7',
}

function precisionFor(bars) {
  const prices = bars.flatMap(b => [b.high, b.low, b.close, b.open])
  // Trailing zeroes in the REST strings are padding. Use the observed increments.
  return Math.min(14, Math.max(2, ...prices.map(price => {
    const [value, exponent] = String(price).split('e')
    return (value.split('.')[1]?.length || 0) - Number(exponent || 0)
  })))
}

export function makePlot(container, options, inspect) {
  const chart = createChart(container, {
    autoSize: true,
    layout: {
      background: { color: '#161719' }, textColor: '#a3a8b3', fontSize: 10,
      panes: { separatorColor: '#34363b', separatorHoverColor: '#635040' },
    },
    grid: { vertLines: { color: '#202225' }, horzLines: { color: '#25272a' } },
    rightPriceScale: { borderColor: '#303338', scaleMargins: { top: 0.12, bottom: options.volume ? 0.23 : 0.12 } },
    timeScale: { timeVisible: true, secondsVisible: false, rightOffset: 5, borderColor: '#303338' },
    crosshair: { mode: CrosshairMode.Normal },
    handleScroll: { vertTouchDrag: false },
  })
  const price = chart.addSeries(CandlestickSeries, {
    upColor: green, downColor: red, wickUpColor: green, wickDownColor: red, borderVisible: false,
  })
  const markers = createSeriesMarkers(price, [], { zOrder: 'top' })
  const volume = options.volume && chart.addSeries(HistogramSeries, {
    priceScaleId: 'volume', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false,
  })
  if (volume) volume.priceScale().applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } })
  const studies = new Map()
  const common = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerRadius: 3 }
  function line(key, pane, color, style = LineStyle.Solid) {
    const series = chart.addSeries(LineSeries, { ...common, color, lineWidth: 1, lineStyle: style }, pane)
    studies.set(key, series)
    return series
  }
  for (const key of ['ema20', 'ema50', 'ema100']) if (options[key]) line(key, 0, colors[key])
  if (options.bands) {
    for (const key of ['upper', 'lower', 'middle']) {
      line(key, 0, colors.bands, key === 'middle' ? LineStyle.Dashed : LineStyle.Solid)
    }
  }
  chart.panes()[0].setStretchFactor(3)
  function pane(title) {
    const index = chart.panes().length
    const study = chart.addPane()
    study.setStretchFactor(1)
    createTextWatermark(study, {
      horzAlign: 'left', vertAlign: 'top',
      lines: [{ text: '   ' + title, fontSize: 11, lineHeight: 25, color: '#bbc0cd' }],
    })
    return index
  }
  if (options.rsi) {
    const rsi = line('rsi', pane('RSI 14'), colors.rsi)
    for (const level of [30, 70]) rsi.createPriceLine({
      price: level, color: '#76648b', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false,
    })
  }
  if (options.macd) {
    const index = pane('MACD 12, 26, 9')
    studies.set('histogram', chart.addSeries(HistogramSeries, common, index))
    line('macdLine', index, colors.macd)
    line('signalLine', index, orange)
  }
  if (options.adx) {
    const index = pane('ADX 14   /   +DI   /   −DI')
    line('adx', index, colors.adx)
    line('plusDI', index, green)
    line('minusDI', index, red)
  }
  function pointer({ time, point }) {
    inspect(time && point ? { time, right: point.x < chart.paneSize().width / 2 } : null)
  }
  chart.subscribeCrosshairMove(pointer)
  chart.subscribeClick(pointer)
  const scale = chart.timeScale()
  let lastPrecision, bars = []
  let priceLines = [], lastOverlayKey = ''
  let tradeSeries = [], lastTradeKey = ''
  return {
    dispose() { chart.remove() },
    range() { return scale.getVisibleLogicalRange() },
    focus(time, range) {
      if (range) return scale.setVisibleLogicalRange(range)
      const size = Math.min(110, Math.max(32, Math.round(container.clientWidth / 10)))
      const center = time && scale.timeToIndex(time)
      const to = Math.min(bars.length + 4, center == null ? Infinity : center + size / 2)
      scale.setVisibleLogicalRange({ from: Math.max(-1, to - size), to })
    },
    update(data, values, events, overlay = []) {
      if (bars !== data) {
        bars = data
        const precision = precisionFor(bars)
        if (precision !== lastPrecision) {
          const format = { type: 'price', precision, minMove: 10 ** -precision }
          price.applyOptions({ priceFormat: format })
          for (const [key, series] of studies) {
            if (['rsi', 'adx', 'plusDI', 'minusDI'].includes(key)) continue
            const digits = ['histogram', 'macdLine', 'signalLine'].includes(key) ? precision + 2 : precision
            series.applyOptions({ priceFormat: { ...format, precision: digits, minMove: 10 ** -digits } })
          }
          lastPrecision = precision
        }
        price.setData(bars)
        if (volume) volume.setData(bars.map(b => ({
          time: b.time, value: b.volume, color: b.close >= b.open ? '#6cd3a454' : '#ef858b54',
        })))
        for (const [key, series] of studies) {
          const points = []
          values[key].forEach((value, i) => {
            if (!Number.isFinite(value)) return
            const point = { time: bars[i].time, value }
            if (key === 'histogram') point.color = value >= 0 ? green : red
            points.push(point)
          })
          series.setData(points)
        }
      }
      // Lightweight Charts otherwise snaps a marker in a gap to an unrelated bar.
      const times = new Set(bars.map(b => b.time))
      const seen = new Set()
      const marks = []
      for (const { time, action, price: fillRaw, chartPrice } of events) {
        const id = time + action
        if (!times.has(time) || seen.has(id)) continue
        seen.add(id)
        const buy = action === 'BUY', sell = action === 'SELL' || action === 'EXIT'
        marks.push({ time, color: colors[action], position: buy ? 'belowBar' : 'aboveBar',
          shape: buy ? 'arrowUp' : sell ? 'arrowDown' : action === 'SKIP' ? 'square' : 'circle',
          size: buy || sell ? 1.2 : 0.6 })
        const fill = Number(chartPrice ?? fillRaw)
        if ((buy || sell) && Number.isFinite(fill) && fill > 0) {
          marks.push({ time, color: '#f5f7fa', position: 'atPriceMiddle', price: fill, shape: 'circle', size: 0.55 })
        }
      }
      markers.setMarkers(marks)

      const visibleTrades = tradeConnectors(events)
        .filter(item => times.has(item.fromTime) && times.has(item.toTime))
        .slice(-30)
      const tradeKey = JSON.stringify(visibleTrades)
      if (tradeKey !== lastTradeKey) {
        for (const series of tradeSeries) chart.removeSeries(series)
        tradeSeries = visibleTrades.map(item => {
          const series = chart.addSeries(LineSeries, {
            color: item.win ? '#6cd3a4b8' : '#ef858bb8',
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerVisible: false,
            autoscaleInfoProvider: () => null,
          }, 0)
          series.setData([
            { time: item.fromTime, value: item.fromPrice },
            { time: item.toTime, value: item.toPrice },
          ])
          return series
        })
        lastTradeKey = tradeKey
      }

      const overlayKey = JSON.stringify(overlay)
      if (overlayKey !== lastOverlayKey) {
        for (const existing of priceLines) price.removePriceLine(existing)
        priceLines = overlay.map(item => price.createPriceLine({
          price: item.price,
          color: item.color,
          lineWidth: 1,
          lineStyle: item.style === 'dotted' ? LineStyle.Dotted : LineStyle.Dashed,
          axisLabelVisible: true,
          title: item.title,
        }))
        lastOverlayKey = overlayKey
      }
    },
  }
}
