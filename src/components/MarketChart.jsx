import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CandlestickChart, LocateFixed, Pin, Radio, RotateCcw } from 'lucide-react'
import { Dropdown } from './Controls'
import { useCandles } from '../hooks/useCandles'
import { intervals, pairEvents } from '../lib/candles'
import { indicatorSeries } from '../lib/indicators'
import { colors, makePlot } from '../lib/marketPlot'
import { amount, baseAsset, chartSymbolFor, dateTime, decimalText, feeRates, number, pairLabel, percent, positionInfo, quoteCurrency, reasonLabels, unitPrice } from '../lib/portfolio'
import './MarketChart.css'

const toggles = {
  volume: 'Volume', ema20: 'EMA 20', ema50: 'EMA 50', ema100: 'EMA 100', bands: 'BB 20, 2',
  rsi: 'RSI', macd: 'MACD', adx: 'ADX / DI',
}
const labels = { ...toggles, adx: 'ADX', middle: 'BB mid', upper: 'BB upper', lower: 'BB lower',
  macdLine: 'MACD', signalLine: 'Signal', histogram: 'Hist', plusDI: '+DI', minusDI: '−DI' }
const studyColors = { ...colors, upper: colors.bands, middle: colors.bands, lower: colors.bands,
  macdLine: colors.macd, signalLine: colors.EXIT, plusDI: colors.BUY, minusDI: colors.SELL }
const initial = { volume: true }
const eventLabels = { BUY: 'Buy', SELL: 'Sell', EXIT: 'Forced sale', HOLD: 'Hold', SKIP: 'Skip' }
const eventTitle = event => event.exitTrigger === 'take_profit'
  ? 'Take profit' : event.exitTrigger === 'stop_loss' ? 'Stop loss' : eventLabels[event.action]
const eventColor = event => event?.exitTrigger === 'take_profit' ? colors.BUY : (colors[event?.action] || '#f5f7fa')

function MarkerDetails({ items, asset, currency }) {
  return items.map((event, i) => <div className="marker-info" key={i}>
    <strong style={{ color: eventColor(event) }}>
      {eventTitle(event)} · {asset}
    </strong>
    <span>{dateTime(event.at)}:{new Date(event.at).toISOString().slice(17, 19)} UTC</span>
    {event.quantity != null && <span>{decimalText(event.quantity)} {asset} @ {unitPrice(event.price, currency)}</span>}
    {event.netPnlPercent != null && <span>Net PnL {percent(event.netPnlPercent)}</span>}
    {event.next && <span>Switched to {baseAsset(event.next)} · rule-based exit</span>}
    {event.confidence != null && <span>{event.signal} confidence {event.confidence.toFixed(2)}%</span>}
    {event.reason && <span>{reasonLabels[event.reason] || event.reason}</span>}
  </div>)
}

function Plot({ bars, studies, events, overlay, options, target, asset, currency, reset }) {
  const container = useRef(null)
  const plot = useRef(null)
  const previousRange = useRef(null)
  const [cursor, setCursor] = useState(null)
  const values = useMemo(() => indicatorSeries(bars, studies), [bars, studies])
  const panes = ['rsi', 'macd', 'adx'].filter(key => studies[key]).length
  useLayoutEffect(() => {
    const instance = makePlot(container.current, studies, setCursor)
    plot.current = instance
    return () => {
      previousRange.current = instance.range()
      instance.dispose()
    }
  }, [studies])
  useLayoutEffect(() => {
    plot.current.update(bars, values, events, overlay)
  }, [bars, values, events, overlay])
  useLayoutEffect(() => {
    plot.current.focus(target, previousRange.current)
    previousRange.current = null
  }, [studies, target, reset])

  const index = bars.findIndex(b => b.time === cursor?.time)
  const i = index < 0 ? bars.length - 1 : index
  const bar = bars[i]
  const hits = cursor ? events.filter(event => event.time === cursor.time) : []
  return <>
    <div className="ohlc-line">
      <span>{dateTime(bar.time * 1000)} UTC</span>
      {['open', 'high', 'low', 'close', ...(studies.volume ? ['volume'] : [])].map(key =>
        <span key={key}>{key[0].toUpperCase()} <b className={bar.close >= bar.open ? 'positive' : 'negative'}>{decimalText(bar[key])}</b></span>)}
    </div>
    {Object.keys(values).length > 0 && <div className="study-readings">
      {Object.entries(values).map(([key, series]) => <span key={key} style={{ color: studyColors[key] }}>
        {labels[key]} {Number.isFinite(series[i]) ? decimalText(Number(series[i].toPrecision(7))) : '—'}
      </span>)}
    </div>}
    <div className="plot-wrap">
      <div ref={container} className="candle-plot" style={{ '--study-height': panes * 135 + 'px' }}
        role="img" aria-label={`${asset} / USDT signal candlesticks, UTC. Drag to pan or pinch to zoom.`} />
      {hits.length > 0 && <div className={`marker-tooltip ${cursor.right ? 'on-right' : ''}`}>
        <MarkerDetails items={hits.slice(0, 2)} asset={asset} currency={currency} />
        {hits.length > 2 && <small>+{hits.length - 2} more · Use Jump to event</small>}
      </div>}
    </div>
    <div className="marker-legend">
      {Object.entries(eventLabels).map(([action, label]) => {
        if (action === 'EXIT' && !events.some(event => event.action === 'EXIT')) return null
        if (['HOLD', 'SKIP'].includes(action)) return <button type="button" key={action}
          style={{ '--study-color': colors[action] }} aria-pressed={Boolean(options.flags[action.toLowerCase()])}
          onClick={() => options.toggle(action.toLowerCase())}>{label}</button>
        return <span key={action}><i style={{ color: colors[action] }}>{action === 'BUY' ? '↑' : '↓'}</i> {label}</span>
      })}
      <span><i style={{ color: '#f5f7fa' }}>•</i> Fill price</span>
      <span>Hover or tap a candle for its decisions</span>
    </div>
  </>
}

function ChartWindow({ symbol, candleSymbol, currency, interval, target, endTime, options, studies, events, overlay, reset }) {
  const { bars, error, retry } = useCandles(candleSymbol, interval, endTime)
  return <>
    {error && <div className="chart-warning" role="status">
      {bars.length ? 'Showing last known candles.' : 'Candles unavailable.'} {error}
      <button className="text-button" onClick={retry}>Retry</button>
    </div>}
    {!bars.length && !error && <div className="plot-loading">Loading {candleSymbol} candles…</div>}
    {!!bars.length && <Plot {...{ bars, studies, events, overlay, options, target, reset, currency }} asset={baseAsset(symbol)} />}
  </>
}

function historicWindowEnd(selected, interval, now) {
  if (!selected) return null
  const step = intervals[interval] * 1000
  const at = selected.time * 1000
  // Leave room to inspect how the price moved after an older trade.
  return at < now - 900 * step ? at + 100 * step : null
}

function PairChart({ symbol, rows, latest, session, interval, studies, flags, setFlags, focus }) {
  const [jumpChoice, setJumpChoice] = useState({ value: 'latest', historicEnd: null, forFocus: null, reset: 0 })
  const currency = quoteCurrency(session, symbol)
  const isIdr = currency === 'IDR'
  const candleSymbol = chartSymbolFor(symbol)
  const events = useMemo(() => pairEvents(rows, symbol, interval, flags), [rows, symbol, interval, flags])
  const eventOptions = useMemo(() => [
    { value: 'latest', label: events.length ? 'Jump to event' : 'No visible events', icon: LocateFixed },
    ...events.slice().reverse().map(event => ({
      value: event.at + event.action, label: `${dateTime(event.at)} UTC · ${eventTitle(event)}`,
      color: eventColor(event),
    })),
  ], [events])
  const usingFocus = Boolean(focus && focus.symbol === symbol && jumpChoice.forFocus !== focus.nonce)
  const jump = usingFocus ? focus.at + focus.action : jumpChoice.value
  const selection = events.find(event => event.at + event.action === jump)
  const target = selection?.time
  const historicEnd = usingFocus ? historicWindowEnd(selection, interval, focus.nonce) : jumpChoice.historicEnd
  const reset = usingFocus ? focus.nonce : jumpChoice.reset
  const overlay = useMemo(() => {
    const lines = []
    if (!historicEnd && latest?.symbol === symbol && number(latest.asset_after) > 0) {
      const info = positionInfo(latest, session)
      const fx = number(latest?.indicators?.implied_usdt_idr)
      const rawEntry = info.entryPrice ?? (latest.action === 'BUY' ? number(latest.fill_price) : null)
      const chartEntry = isIdr
        ? (info.entryBinancePriceUsdt ?? number(latest?.indicators?.binance_price_usdt) ?? (rawEntry && fx > 0 ? rawEntry / fx : null))
        : rawEntry
      if (chartEntry && chartEntry > 0) {
        const tp = info.takeProfitPercent ?? (isIdr ? 0.03 : 0.02)
        const trail = info.trailingStopPercent ?? 0
        const sl = info.stopLossPercent ?? (isIdr ? 0.025 : 0.02)
        const tpLabel = amount(tp * 100, 2).replace(/\.?0+$/, '')
        const slLabel = amount(sl * 100, 2).replace(/\.?0+$/, '')
        if (info.exitBasis === 'raw_price') {
          if (trail > 0 && info.trailingArmed && info.trailingFloorRawPercent !== null) {
            const floorRate = info.trailingFloorRawPercent / 100
            const floorLabel = `${info.trailingFloorRawPercent >= 0 ? '+' : ''}${amount(info.trailingFloorRawPercent, 2).replace(/\.?0+$/, '')}%`
            lines.push({ price: chartEntry * (1 + floorRate), color: colors.BUY, style: 'dashed', title: `Trail ${floorLabel}` })
          } else {
            lines.push({ price: chartEntry * (1 + tp), color: colors.BUY, style: 'dashed', title: trail > 0 ? `TP arm +${tpLabel}%` : `TP +${tpLabel}%` })
          }
          lines.push(
            { price: chartEntry, color: '#ee9b5f', style: 'dotted', title: 'Entry' },
            { price: chartEntry * (1 - sl), color: colors.SELL, style: 'dashed', title: `SL −${slLabel}%` },
          )
        } else {
          const { buy, sell } = feeRates(session)
          const factor = (1 - (buy ?? 0.001)) * (1 - (sell ?? 0.001))
          if (trail > 0 && info.trailingArmed && info.trailingFloorPercent !== null) {
            const floorRate = info.trailingFloorPercent / 100
            const floorLabel = `${info.trailingFloorPercent >= 0 ? '+' : ''}${amount(info.trailingFloorPercent, 2).replace(/\.?0+$/, '')}%`
            lines.push({ price: chartEntry * (1 + floorRate) / factor, color: colors.BUY, style: 'dashed', title: `Trail ${floorLabel}` })
          } else {
            lines.push({ price: chartEntry * (1 + tp) / factor, color: colors.BUY, style: 'dashed', title: trail > 0 ? `TP arm +${tpLabel}%` : `TP +${tpLabel}%` })
          }
          lines.push(
            { price: chartEntry, color: '#ee9b5f', style: 'dotted', title: 'Entry' },
            { price: chartEntry * (1 - sl) / factor, color: colors.SELL, style: 'dashed', title: `SL −${slLabel}%` },
          )
        }
      }
    }
    const selPrice = number(selection?.chartPrice ?? selection?.price)
    if (selPrice && selPrice > 0) {
      lines.push({
        price: selPrice,
        color: eventColor(selection),
        style: 'dashed',
        title: eventTitle(selection),
      })
    }
    return lines
  }, [historicEnd, latest, session, symbol, isIdr, selection])
  function go(value) {
    const selected = events.find(event => event.at + event.action === value)
    setJumpChoice(prev => ({
      value,
      historicEnd: historicWindowEnd(selected, interval, Date.now()),
      forFocus: focus?.nonce ?? null,
      reset: prev.reset + 1,
    }))
  }
  function toggle(key) {
    if (selection?.action.toLowerCase() === key) go('latest')
    setFlags(old => ({ ...old, [key]: !old[key] }))
  }
  return <>
    <div className="chart-navigation">
      <Dropdown label="Jump to recorded event" icon={LocateFixed} disabled={!events.length} lazy
        value={selection ? jump : 'latest'} onChange={go} options={eventOptions} />
      <span>{historicEnd ? 'Historical window' : 'Latest candles'} · {interval} · {isIdr ? 'USDT (signal feed)' : 'USDT'}</span>
      <button className="text-button" onClick={() => go('latest')}><RotateCcw size={13} /> Latest</button>
    </div>
    {selection && <div className="selected-trade"><MarkerDetails items={[selection]} asset={baseAsset(symbol)} currency={currency} /></div>}
    <ChartWindow key={historicEnd} symbol={symbol} candleSymbol={candleSymbol} currency={currency} interval={interval} target={target} endTime={historicEnd}
      options={{ flags, toggle }} studies={studies} events={events} overlay={overlay} reset={reset} />
  </>
}

function MarketChart({ active, rows, latest, session, timeframe, focus }) {
  const sectionRef = useRef(null)
  const [pairChoice, setPairChoice] = useState({ mode: 'follow', forFocus: null })
  const [interval, setIntervalChoice] = useState(() => (intervals[timeframe] ? timeframe : '15m'))
  const [studies, setStudies] = useState(initial)
  const [flags, setFlags] = useState({})
  useEffect(() => {
    if (focus?.nonce) sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [focus?.nonce])
  const pair = focus && pairChoice.forFocus !== focus.nonce ? focus.symbol : pairChoice.mode
  const pairs = useMemo(() => [...new Set([
    focus?.symbol,
    ...rows.flatMap(row => [row.symbol, row.rotation?.from_symbol]),
  ].filter(Boolean))], [rows, focus?.symbol])
  const symbol = pairs.includes(pair) ? pair : active
  const isIdr = quoteCurrency(session, symbol) === 'IDR'
  return <section ref={sectionRef} className="panel market-chart" aria-label="Market chart">
    <div className="panel-heading">
      <h2><CandlestickChart size={17} /> Market chart</h2>
      <Dropdown label="Chart pair" value={pair === symbol ? pair : 'follow'}
        onChange={next => setPairChoice({ mode: next, forFocus: focus?.nonce ?? null })}
        icon={pair === symbol ? Pin : Radio} options={[
          { value: 'follow', label: `Follow active · ${pairLabel(active, session)}`, icon: Radio },
          ...pairs.map(s => ({ value: s, label: `${pairLabel(s, session)}${active === s ? ' · Pin' : ''}`, icon: Pin })),
        ]} />
      <div className="range-tabs" aria-label="Chart interval">
        {Object.keys(intervals).map(key => <button key={key} className={interval === key ? 'active' : ''}
          aria-pressed={interval === key} onClick={() => setIntervalChoice(key)}>{key}</button>)}
      </div>
    </div>
    <div className="study-controls" aria-label="Indicators">
      {Object.entries(toggles).map(([key, label]) =>
        <button key={key} aria-pressed={Boolean(studies[key])} style={{ '--study-color': colors[key] }}
          onClick={() => setStudies(old => ({ ...old, [key]: !old[key] }))}>{label}</button>)}
    </div>
    <PairChart key={symbol + interval} {...{ symbol, interval, rows, latest, session, studies, flags, setFlags, focus }} />
    <footer>
      <span>{isIdr ? 'Binance BTCUSDT signal candles (matches Gemini inputs) · Fills executed on Tokocrypto BTC_IDR.' : 'Binance Spot · Indicators follow the displayed candles. See Activity for the original snapshots.'}</span>
      <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer">TradingView Lightweight Charts™</a>
    </footer>
  </section>
}

export default memo(MarketChart)
