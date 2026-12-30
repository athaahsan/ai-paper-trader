import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { mergeCandles, pairEvents, parseCandles, tradeConnectors } from '../src/lib/candles.js'
import { indicatorSeries } from '../src/lib/indicators.js'

const seconds = time => Date.parse('2026-12-29T' + time + 'Z') / 1000
const run = {
  symbol: 'PEPEUSDT', action: 'BUY', selected_signal: 'BUY', buy_probability: 0.81,
  fill_price: '0.00000001', quantity_asset: '1000000000',
  quote_observed_at: '2026-12-29T12:15:01Z', candle_close_at: '2026-12-29T12:15:00Z',
  rotation: { from_symbol: 'SOLUSDT', quantity: '0.91', fill_price: '113.01',
    quote_observed_at: '2026-12-29T12:14:58Z' },
}

test('plot each side of a rotation on its own symbol and actual quote candle', () => {
  const [exit] = pairEvents([run], 'SOLUSDT', '15m', {})
  const [buy] = pairEvents([run], 'PEPEUSDT', '15m', {})
  assert.equal(exit.time, seconds('12:00:00'))
  assert.equal(exit.action, 'EXIT')
  assert.equal(exit.quantity, '0.91')
  assert.equal(exit.confidence, undefined)
  assert.equal(buy.time, seconds('12:15:00'))
  assert.equal(buy.price, '0.00000001')
  assert.equal(buy.confidence, 81)
  assert.equal(pairEvents([run], 'SOLUSDT', '5m', {})[0].time, seconds('12:10:00'))
  assert.equal(pairEvents([run], 'PEPEUSDT', '1m', {})[0].time, seconds('12:15:00'))
  assert.equal(pairEvents([run], 'PEPEUSDT', '5m', {})[0].time, seconds('12:15:00'))
  assert.equal(pairEvents([run], 'PEPEUSDT', '1h', {})[0].time, seconds('12:00:00'))
  assert.equal(pairEvents([run], 'OTHERUSDT', '15m', {}).length, 0)
})

test('forced exit survives a failed decision, zero-quantity switches have no exit', () => {
  const error = { ...run, action: 'ERROR' }
  assert.equal(pairEvents([error], 'SOLUSDT', '15m', {}).length, 1)
  assert.equal(pairEvents([error], 'PEPEUSDT', '15m', {}).length, 0)
  const flat = { ...run, rotation: { ...run.rotation, quantity: '0' } }
  assert.equal(pairEvents([flat], 'SOLUSDT', '15m', {}).length, 0)
})

test('optional markers retain all decisions sharing a chart candle in time order', () => {
  const hold = { ...run, rotation: null, action: 'HOLD', quote_observed_at: '2026-12-29T12:03:00Z' }
  const skip = { ...hold, action: 'SKIP', quote_observed_at: '2026-12-29T12:37:00Z' }
  const events = options => pairEvents([skip, run, hold], 'PEPEUSDT', '1h', options).map(e => e.action)
  assert.deepEqual(events({}), ['BUY'])
  assert.deepEqual(events({ hold: true, skip: true }), ['HOLD', 'BUY', 'SKIP'])
})

test('tradeConnectors pairs buys with subsequent sells and classifies TP/SL outcome', () => {
  const paired = tradeConnectors([
    { action: 'BUY', time: 300, price: '100' },
    { action: 'SELL', time: 900, price: '102.5', exitTrigger: 'take_profit', netPnlPercent: 2.3 },
    { action: 'BUY', time: 1200, price: '105' },
    { action: 'SELL', time: 1200, price: '103', exitTrigger: 'stop_loss', netPnlPercent: -2.1 },
    { action: 'BUY', time: 1500, price: '104' },
    { action: 'SELL', time: 2100, price: '101.8', exitTrigger: 'stop_loss', netPnlPercent: -2.3 },
    { action: 'BUY', time: 2400, price: '102' },
  ])
  assert.deepEqual(paired, [
    { fromTime: 300, fromPrice: 100, toTime: 900, toPrice: 102.5, win: true },
    { fromTime: 1500, fromPrice: 104, toTime: 2100, toPrice: 101.8, win: false },
  ])
})

test('a refreshed forming candle replaces its previous values without duplicating time', () => {
  const raw = (time, close) => [time * 1000, '2', '4', '1', close, '10']
  const first = parseCandles([raw(900, 2), raw(1800, 3)])
  const batch = parseCandles([raw(1800, 4), raw(2700, 1)])
  assert.deepEqual(mergeCandles(first, batch).map(bar => bar.close), [2, 4, 1])
  assert.throws(() => parseCandles([raw(900, 5)]))
  assert.throws(() => parseCandles([raw(900, 2), raw(900, 1)]))
})

test('chart overlays and all three panes agree with the GAS calculations for the same bars', () => {
  const gas = vm.createContext({})
  vm.runInContext(readFileSync(new URL('../gas/Code.gs', import.meta.url), 'utf8'), gas)
  const bars = Array.from({ length: 1000 }, (_, i) => {
    const close = (100 + 5 * Math.sin(i / 8) + 2 * Math.cos(i / 4)) * 1e-9
    return { close, high: close + 2e-9, low: close - 1e-9 }
  })
  const chart = indicatorSeries(bars, { ema20: true, ema50: true, ema100: true, bands: true, rsi: true, macd: true, adx: true })
  for (const n of [300, 560, 1000]) {
    const input = gas.technicalPayload(bars.slice(0, n), 'TESTUSDT')
    for (const period of [20, 50, 100]) {
      assert.equal(gas.priceValue(chart['ema' + period][n - 1]), input['ema_' + period])
    }
    for (const key of ['upper', 'middle', 'lower']) {
      assert.equal(gas.priceValue(chart[key][n - 1]), input['bollinger_' + key + '_20_2'])
    }
    assert.equal(gas.r4(chart.rsi[n - 1]), input.rsi_14_last_7.at(-1))
    assert.equal(gas.priceValue(chart.histogram[n - 1]), input.macd_histogram_12_26_9_last_7.at(-1))
    assert.equal(gas.r4(chart.adx[n - 1]), input.adx_14)
    assert.equal(gas.r4(chart.plusDI[n - 1]), input.positive_di_14)
    assert.equal(gas.r4(chart.minusDI[n - 1]), input.negative_di_14)
  }
})
