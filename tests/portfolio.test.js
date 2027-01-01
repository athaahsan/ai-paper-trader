import test from 'node:test'
import assert from 'node:assert/strict'
import {
  baseAsset, coinIconUrls, compactVolume, costTotals, decimalText, durationText, equityPoints, exitTrigger, feeSummary,
  isHoldingRun, livePositionPnl, marketQuote, modelInputs, modelName, pairedTrades, portfolio, positionInfo,
  rankingVolumePool, rankingWindow, relativeLead, switchLeadThreshold, topGainersList, tradeCount, unitPrice,
} from '../src/lib/portfolio.js'

const session = { initial_cash_usdt: '1000' }
const now = Date.parse('2026-12-29T10:00:00Z')
const run = {
  symbol: 'PEPEUSDT', cash_after: '900', asset_after: '9990000000',
  mark_price: '0.00000001', recorded_at: new Date(now - 5000).toISOString(),
}

test('before the first run the portfolio contains only starting cash', () => {
  const initial = portfolio(session, null, null)
  assert.equal(initial.equity, 1000)
  assert.equal(initial.allocation, 0)
  assert.equal(initial.returnPercent, 0)
  assert.equal(portfolio(null, null, null).equity, null)
})

test('discard previous pair prices even when a switch has no quote', () => {
  const old = { symbol: 'SOLUSDT', price: 110, mark_price: 109, receivedAt: now }
  assert.equal(marketQuote(run.symbol, { quote: old }, old, now).quote, null)
  assert.equal(portfolio(session, run, old).equity, null)
  const { quote, fresh } = marketQuote(run.symbol, { quote: old }, run, now)
  assert.equal(fresh, false)
  assert.equal(portfolio(session, run, quote).equity, 999.9)
})

test('prefer a recent ticker, then a newer recorded mark on feed failure', () => {
  const ticker = { symbol: run.symbol, price: 0.00000002, receivedAt: now }
  const live = marketQuote(run.symbol, { quote: ticker }, run, now)
  assert.equal(live.fresh, true)
  assert.equal(portfolio(session, run, live.quote).equity, 1099.8)
  const stale = marketQuote(run.symbol, { quote: { ...ticker, receivedAt: now - 60000 }, error: 'offline' }, run, now)
  assert.equal(stale.fresh, false)
  assert.equal(stale.quote.price, 1e-8)
})

test('a forced exit and a buy are two trades but their saved fee is already combined', () => {
  const rotation = { quantity: '1.45', fee_usdt: '0.1', from_symbol: 'SOLUSDT' }
  const buy = { ...run, rotation, action: 'BUY', fee_equivalent_usdt: '0.2' }
  const error = { ...run, rotation, action: 'ERROR', asset_after: '0', mark_price: null }
  assert.equal(tradeCount([buy]), 2)
  assert.equal(costTotals([buy]).tradingFees, 0.2)
  assert.equal(tradeCount([error]), 1)
  assert.equal(portfolio(session, error, null).equity, 900)
  assert.equal(tradeCount([{ ...error, rotation: { quantity: '0' } }]), 0)
})

test('historical points use the mark recorded for each pair', () => {
  const old = { ...run, symbol: 'SOLUSDT', asset_after: 1, mark_price: 110,
    recorded_at: new Date(now - 900000).toISOString() }
  const points = equityPoints([{ ...run, mark_price: null }, run, old])
  assert.deepEqual(points.map(p => p.value), [1010, 999.9])
})

test('ranking and timing metadata stay outside model inputs', () => {
  const indicators = {
    top_gainers: [{ symbol: 'PUMPUSDT', change_percent: 4 }],
    top_gainers_window: '8h',
    top_gainers_24h: [],
    top_gainers_volume_pool: 20,
    switch_lead_threshold: 0.05,
    leader_relative_lead: 0.0424,
    active_pair_rank: 4,
    active_pair_change_percent: 3.8,
    active_pair_market_cap_rank: 26,
    position_mode: 'holding',
    entry_usdt: '500',
    entry_price: '500',
    entry_at: 'time',
    take_profit_percent: 0.02,
    stop_loss_percent: 0.02,
    net_pnl_usdt: '10',
    net_pnl_percent: 2,
    exit_trigger: 'take_profit',
    snapshot_at: 'time',
    last_candle_is_closed: false,
    candle_open_at: 'time',
  }
  assert.deepEqual(modelInputs({ indicators }), {})
  assert.deepEqual(modelInputs({ indicators: { ...indicators, ema_20: 1e-8 } }), { ema_20: 1e-8 })
  assert.equal(rankingWindow({ indicators }), '8h')
  assert.equal(rankingWindow({ indicators: { top_gainers_window: '1d' } }), '24h')
  assert.equal(rankingVolumePool({ indicators }), 20)
  assert.equal(compactVolume(1_100_000_000), '$1.1B')
  assert.equal(compactVolume(59_420_000), '$59.4M')
  assert.equal(compactVolume(450_000), '$450K')
  assert.equal(compactVolume(0), null)
  assert.equal(switchLeadThreshold({ indicators }), 0.05)
  assert.equal(relativeLead({ indicators }), 0.0424)
  assert.equal(topGainersList({ indicators })[0].symbol, 'PUMPUSDT')
  assert.equal(rankingWindow({ indicators: { top_gainers_24h: [{ symbol: 'SOLUSDT' }] } }), '24h')
})

test('position helpers compute live net PnL and format asymmetric fee rates', () => {
  const holdRun = {
    symbol: 'ZECUSDT', action: 'HOLD', asset_after: '0.999',
    buy_probability: null, sell_probability: null,
    indicators: {
      position_mode: 'holding', entry_usdt: '500', entry_price: '500',
      net_pnl_usdt: '5', net_pnl_percent: 1, take_profit_percent: 0.02, stop_loss_percent: 0.02,
    },
  }
  const sess = { buy_fee_rate: '0.001', sell_fee_rate: '0.001', take_profit_percent: '0.02', stop_loss_percent: '0.02' }
  assert.equal(isHoldingRun(holdRun), true)
  assert.equal(exitTrigger({ exit_trigger: 'take_profit' }), 'take_profit')
  assert.equal(positionInfo(holdRun, sess).entryPrice, 500)
  const live = livePositionPnl(holdRun, sess, { symbol: 'ZECUSDT', price: 512 })
  assert.equal(live.live, true)
  assert.ok(Math.abs(live.netPnlPercent - 2.1953) < 0.001)
  assert.equal(feeSummary(sess), 'Buy 0.1% · Sell 0.1%')
  assert.equal(feeSummary({ buy_fee_rate: '0.002222', sell_fee_rate: '0.004322' }), 'Buy 0.222% · Sell 0.432%')
})

test('preserve small prices, signed indicators and numeric asset prefixes', () => {
  assert.equal(unitPrice('0.00000001'), '$0.00000001')
  assert.equal(unitPrice(null), '—')
  assert.equal(decimalText(-7.68605844e-11), '-0.0000000000768605844')
  assert.equal(baseAsset('1000SATSUSDT'), '1000SATS')
  assert.equal(modelName('google/gemini-decision-2-20261215'), 'google/gemini-decision-2')
  assert.equal(modelName('~google/gemini-decision-latest'), 'google/gemini-decision-latest')
  assert.equal(modelName(null), '')
  assert.deepEqual(coinIconUrls('PUMP'), [
    'https://bin.bnbstatic.com/static/assets/logos/PUMP.png',
    'https://assets.coincap.io/assets/icons/pump@2x.png',
  ])
  assert.equal(coinIconUrls('币安人生')[0],
    'https://bin.bnbstatic.com/static/assets/logos/%E5%B8%81%E5%AE%89%E4%BA%BA%E7%94%9F.png')
  assert.equal(coinIconUrls('1000PEPE').length, 4)
  assert.deepEqual(coinIconUrls(''), [])
  assert.deepEqual(coinIconUrls('../BTC'), [])
})

test('pairedTrades matches BUY to SELL, preserves open trades and window-edge exits, and formats duration', () => {
  const runs = [
    {
      id: 'buy-2', symbol: 'PUMPUSDT', action: 'BUY', buy_probability: '0.736',
      fill_price: '0.00372', notional_usdt: '261.74', quote_observed_at: '2026-12-31T02:35:00Z',
      candle_close_at: '2026-12-31T02:40:00Z',
    },
    {
      id: 'sell-1', symbol: 'STRKUSDT', action: 'SELL', fill_price: '0.07875', notional_usdt: '309.46',
      fee_amount: '0.31', quote_observed_at: '2026-12-31T02:32:00Z', candle_close_at: '2026-12-31T02:35:00.001Z',
      indicators: { exit_trigger: 'take_profit', net_pnl_usdt: '6.26', net_pnl_percent: 2.0682, entry_price: '0.077', entry_usdt: '302.88' },
    },
    {
      id: 'buy-1', symbol: 'STRKUSDT', action: 'BUY', buy_probability: '0.783',
      fill_price: '0.077', notional_usdt: '302.88', quote_observed_at: '2026-12-31T01:50:00Z',
      candle_close_at: '2026-12-31T01:55:00Z',
    },
    {
      id: 'sell-0', symbol: 'ZECUSDT', action: 'SELL', fill_price: '938.3', notional_usdt: '245.59',
      fee_amount: '0.25', quote_observed_at: '2026-12-30T09:34:00Z', candle_close_at: '2026-12-30T09:35:00.001Z',
      indicators: { exit_trigger: 'stop_loss', net_pnl_usdt: '-5.63', net_pnl_percent: -2.24, entry_price: '957.9', entry_usdt: '250.97', entry_at: '2026-12-30T08:50:00Z' },
    },
  ]
  const trades = pairedTrades(runs)
  assert.equal(trades.length, 3)
  assert.equal(trades[0].status, 'open')
  assert.equal(trades[0].symbol, 'PUMPUSDT')
  assert.equal(trades[0].buyProbability, 0.736)
  assert.equal(trades[1].status, 'closed')
  assert.equal(trades[1].exitTrigger, 'take_profit')
  assert.equal(trades[1].buyProbability, 0.783)
  assert.equal(durationText(trades[1].durationMs), '42m')
  assert.equal(trades[2].status, 'closed')
  assert.equal(trades[2].exitTrigger, 'stop_loss')
  assert.equal(trades[2].buyProbability, null)
  assert.equal(durationText(trades[2].durationMs), '44m')
  assert.equal(durationText(227 * 60000), '3h 47m')
})
