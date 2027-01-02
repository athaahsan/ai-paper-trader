import { exitTrigger, hasExit, number, runTime } from './portfolio.js'

export const intervals = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '12h': 43200, '1d': 86400 }

export function parseCandles(data) {
  if (!Array.isArray(data) || !data.length) throw new Error('No candles returned by Binance')
  return data.map(([ms, o, h, l, c, v], index) => {
    const time = Number(ms) / 1000
    const [open, high, low, close, volume] = [o, h, l, c, v].map(Number)
    if (!Number.isSafeInteger(time) || (index && ms <= Number(data[index - 1][0])) ||
        ![open, high, low, close, volume].every(Number.isFinite) ||
        low <= 0 || volume < 0 || low > Math.min(open, close) || high < Math.max(open, close)) {
      throw new Error('Invalid Binance candle data')
    }
    return { time, open, high, low, close, volume }
  })
}

export function mergeCandles(previous, batch) {
  // Binance includes the open candle on every refresh. Replace it, never append a duplicate.
  const overlap = previous.findIndex(bar => bar.time >= batch[0].time)
  return [...(overlap < 0 ? previous : previous.slice(0, overlap)), ...batch].slice(-1000)
}

export function pairEvents(rows, symbol, interval, options) {
  const step = intervals[interval] * 1000
  const isIdr = symbol?.endsWith('_IDR')
  const events = []
  function add(event) {
    const ms = Date.parse(event.at)
    if (Number.isFinite(ms)) events.push({ ...event, time: Math.floor(ms / step) * step / 1000 })
  }
  for (const row of rows) {
    // A rotation row belongs to the new pair. Only its exit belongs to the old pair.
    if (row.rotation?.from_symbol === symbol && hasExit(row)) {
      add({ action: 'EXIT', at: row.rotation.quote_observed_at || runTime(row),
        price: row.rotation.fill_price, chartPrice: row.rotation.fill_price,
        quantity: row.rotation.quantity, next: row.symbol })
    }
    if (row.symbol !== symbol || !['BUY', 'SELL', 'HOLD', 'SKIP'].includes(row.action)) continue
    if (row.action === 'HOLD' && !options.hold || row.action === 'SKIP' && !options.skip) continue
    const probability = number(row.selected_signal === 'BUY' ? row.buy_probability : row.sell_probability)
    const fill = number(row.fill_price)
    const binanceRef = number(row.binance_price_usdt ?? row.indicators?.binance_price_usdt)
    const fx = number(row.implied_usdt_idr ?? row.indicators?.implied_usdt_idr)
    // On IDR sessions, candles display BTCUSDT (the exact chart Gemini reads), so plot dots on USD scale.
    const chartPrice = isIdr
      ? (binanceRef && binanceRef > 0 ? binanceRef : (fill && fx > 0 ? fill / fx : null))
      : fill
    add({
      action: row.action, at: runTime(row), price: row.fill_price, chartPrice,
      quantity: row.quantity_asset,
      signal: row.selected_signal, confidence: probability === null ? null : probability * 100,
      reason: row.skip_reason, exitTrigger: exitTrigger(row),
      netPnlPercent: number(row.net_pnl_percent ?? row.indicators?.net_pnl_percent),
    })
  }
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

export function tradeConnectors(events) {
  const connectors = []
  let openBuy = null
  for (const event of events) {
    const fill = number(event.chartPrice ?? event.price)
    if (event.action === 'BUY' && fill !== null && fill > 0) {
      openBuy = { time: event.time, price: fill }
    } else if ((event.action === 'SELL' || event.action === 'EXIT') && openBuy && fill !== null && fill > 0) {
      if (event.time > openBuy.time) {
        const win = event.exitTrigger === 'take_profit'
          ? true
          : event.exitTrigger === 'stop_loss'
            ? false
            : event.netPnlPercent != null
              ? event.netPnlPercent >= 0
              : fill >= openBuy.price
        connectors.push({
          fromTime: openBuy.time, fromPrice: openBuy.price,
          toTime: event.time, toPrice: fill, win,
        })
      }
      openBuy = null
    }
  }
  return connectors
}
