import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const script = readFileSync(new URL('../gas/Code.gs', import.meta.url), 'utf8')
const coins = Array.from({ length: 100 }, (_, i) => ({
  market_cap_rank: i + 1, symbol: i === 3 ? 'usdc' : 'token' + (i + 1),
}))

function sandbox() {
  const data = new Map([
    ['COINGECKO_DEMO_API_KEY', ' demo '], ['SUPABASE_URL', 'https://test.supabase.co'],
    ['SUPABASE_SECRET_KEY', 'secret'], ['OPENROUTER_API_KEY', 'key'],
  ])
  const properties = {
    getProperty: key => data.get(key) ?? null,
    setProperty: (key, value) => data.set(key, value),
    deleteProperty: key => data.delete(key),
  }
  const gas = vm.createContext({
    PropertiesService: { getScriptProperties: () => properties },
    Date: class extends Date { static now() { return gas.now } },
    now: Date.parse('2026-12-29T12:00:00Z'),
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  })
  vm.runInContext(script, gas)
  return gas
}

function rank(list) {
  const changes = { TOKEN101: 90, USDC: 3, TOKEN100: 2, TOKEN1: 1, TOKEN2: -5 }
  const symbols = Object.keys(changes).map(baseAsset => ({
    baseAsset, symbol: baseAsset + 'USDT', quoteAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: true,
  }))
  const gas = sandbox()
  gas.requestJson = url => {
    if (url.startsWith('https://api.coingecko.com/')) {
      assert.equal(new URL(url).searchParams.get('per_page'), '100')
      return list
    }
    if (url.includes('/exchangeInfo')) return { symbols }
    const parsed = new URL(url)
    assert.equal(parsed.pathname, '/api/v3/ticker')
    assert.equal(parsed.searchParams.get('windowSize'), '8h')
    const requested = JSON.parse(parsed.searchParams.get('symbols'))
    assert.ok(!requested.includes('TOKEN101USDT'))
    return requested.map(symbol => ({
      symbol, priceChangePercent: String(changes[symbol.slice(0, -4)]), quoteVolume: '1',
    }))
  }
  return Array.from(gas.topGainers('demo'), item => ({ ...item }))
}

test('rank only matched top 100 pairs, including stablecoins and rank 100 regardless of volume', () => {
  assert.deepEqual(rank(coins), [
    { symbol: 'USDCUSDT', change_percent: 3, market_cap_rank: 4 },
    { symbol: 'TOKEN100USDT', change_percent: 2, market_cap_rank: 100 },
    { symbol: 'TOKEN1USDT', change_percent: 1, market_cap_rank: 1 },
  ])
})

test('stop on a partial or ambiguous market cap list instead of changing the trading pool', () => {
  assert.throws(() => rank(coins.slice(1)), /Incomplete/)
  assert.throws(() => rank([...coins.slice(1), coins[1]]), /Invalid/)
  assert.throws(() => rank([...coins.slice(1), { symbol: 'USDC', market_cap_rank: 1 }]), /Ambiguous/)
})

test('cache validated ranks for an hour and respect Retry-After without using expired data', () => {
  const gas = sandbox()
  let calls = 0
  gas.UrlFetchApp = { fetch(url, options) {
    calls++
    assert.equal(options.headers['x-cg-demo-api-key'], 'demo')
    assert.ok(!url.includes('demo'))
    return {
      getResponseCode: () => calls === 2 ? 429 : 200,
      getHeaders: () => ({ 'Retry-After': '600' }),
      getContentText: () => JSON.stringify(coins),
    }
  } }
  const read = () => gas.topMarketCaps(gas.readSecrets().coinGeckoKey)
  for (let i = 0; i < 12; i++) {
    assert.equal(read().get('USDC'), 4)
    gas.now += 300000
  }
  assert.equal(calls, 1)
  assert.throws(read, /HTTP 429/)
  gas.now += 300000
  assert.throws(read, /rate limit/)
  assert.equal(calls, 2)
  gas.now += 300000
  assert.equal(read().size, 100)
  assert.equal(calls, 3)
})

test('duplicate checks within the same 5m candle skip ranking and candle downloads until the next 5m interval', () => {
  const gas = sandbox()
  let checks = 0, candles = 0
  gas.currentSession = () => ({ id: 'test', timeframe: '5m', take_profit_percent: '0.02', stop_loss_percent: '0.02' })
  gas.latestRun = () => ({
    symbol: 'OLDUSDT', cash_after: '900', asset_after: '0', candle_close_at: '2026-12-29T12:05:00Z',
  })
  gas.rankGainers = () => { checks++; return [{ symbol: 'NEWUSDT', change_percent: 10, market_cap_rank: 5 }] }
  gas.candleSnapshot = () => { candles++; throw new Error('Reached next candle') }
  gas.runPaperTrader()
  gas.now += 120000
  gas.runPaperTrader()
  assert.equal(checks, 0)
  assert.equal(candles, 0)
  gas.now += 180000
  assert.throws(() => gas.runPaperTrader(), /Reached next candle/)
  assert.equal(checks, 1)
  assert.equal(candles, 1)
})

test('candleSnapshot uses 5m intervals from CONFIG.TIMEFRAME', () => {
  const gas = sandbox()
  gas.now = Date.parse('2026-12-29T12:05:30Z')
  gas.Utilities = { sleep() {} }
  const open = Date.parse('2026-12-29T12:05:00Z')
  const makeBars = step => Array.from({ length: 300 }, (_, i) => {
    const start = open - (299 - i) * step
    return [start, '1', '2', '1', '1.5', '10', start + step - 1]
  })
  gas.requestJson = url => {
    assert.equal(new URL(url).searchParams.get('interval'), '5m')
    return makeBars(300000)
  }
  const snap = gas.candleSnapshot('BTCUSDT')
  assert.equal(snap.bars.length, 300)
  assert.equal(snap.bars.at(-1).openTime, open)
  assert.equal(snap.bars.at(-1).closeTime, open + 300000 - 1)

  gas.requestJson = () => makeBars(900000)
  assert.throws(() => gas.candleSnapshot('BTCUSDT'), /Latest 5m candle snapshot is unavailable/)
})

test('freshMarket reuses cached exchangeInfo symbol without an extra exchangeInfo call', () => {
  const gas = sandbox()
  const urls = []
  gas.requestJson = url => {
    urls.push(url)
    if (url.includes('/ticker/bookTicker')) return { symbol: 'BTCUSDT', bidPrice: '100', askPrice: '101' }
    if (url.includes('/ticker/price')) return { symbol: 'BTCUSDT', price: '100.5' }
    throw new Error('Unexpected request: ' + url)
  }
  const market = gas.freshMarket('BTCUSDT', {
    symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: true,
    filters: [
      { filterType: 'LOT_SIZE', minQty: '0.001', maxQty: '100', stepSize: '0.001' },
      { filterType: 'MARKET_LOT_SIZE', minQty: '0.001', maxQty: '100', stepSize: '0.001' },
      { filterType: 'NOTIONAL', minNotional: '5', applyMinToMarket: true, avgPriceMins: 0 },
    ],
  })
  assert.equal(market.baseAsset, 'BTC')
  assert.equal(urls.length, 2)
  assert.ok(!urls.some(u => u.includes('/exchangeInfo')))
})

test('binanceJson retries HTTP 418 and 429 up to twice, but fails immediately on other errors', () => {
  const gas = sandbox()
  const sleeps = []
  gas.Utilities = { sleep: ms => sleeps.push(ms) }
  let calls = 0
  const responses = [
    { code: 418, body: JSON.stringify({ code: -1003, msg: 'IP banned' }) },
    { code: 429, body: JSON.stringify({ code: -1003, msg: 'Too many requests' }) },
    { code: 200, body: JSON.stringify({ ok: true }) },
  ]
  gas.UrlFetchApp = { fetch() {
    const next = responses[calls++]
    return {
      getResponseCode: () => next.code,
      getHeaders: () => ({}),
      getContentText: () => next.body,
    }
  } }
  assert.deepEqual({ ...gas.binanceJson('/api/v3/ticker/price?symbol=BTCUSDT') }, { ok: true })
  assert.equal(calls, 3)
  assert.deepEqual(sleeps, [500, 500])

  calls = 0
  gas.UrlFetchApp = { fetch() {
    calls++
    return {
      getResponseCode: () => 400,
      getHeaders: () => ({}),
      getContentText: () => JSON.stringify({ code: -1121, msg: 'Invalid symbol.' }),
    }
  } }
  assert.throws(() => gas.binanceJson('/api/v3/ticker/price?symbol=BAD'), /Invalid symbol/)
  assert.equal(calls, 1)

  calls = 0
  gas.UrlFetchApp = { fetch() {
    calls++
    return {
      getResponseCode: () => 418,
      getHeaders: () => ({}),
      getContentText: () => JSON.stringify({ code: -1003, msg: 'IP banned' }),
    }
  } }
  assert.throws(() => gas.binanceJson('/api/v3/ticker/price?symbol=BTCUSDT'), /HTTP 418: IP banned/)
  assert.equal(calls, 3)
})

test('evaluatePosition holds inside targets and sells 100% with zero dust at net TP or SL', () => {
  const gas = sandbox()
  const session = {
    id: 'sess-1', fee_rate: '0.001', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
    take_profit_percent: '0.02', stop_loss_percent: '0.02',
  }
  // Bought 1.000 ZEC @ 500 USDT = 500 USDT spent, 0.1% buy fee -> 0.999 ZEC held
  const balances = { cash: gas.decimal('500'), asset: gas.decimal('0.999') }
  const entry = { notional_usdt: '500', fill_price: '500', quote_observed_at: '2026-12-29T12:00:00Z' }
  const makeMarket = bid => ({
    baseAsset: 'ZEC', bid: gas.decimal(bid), ask: gas.decimal(bid), mark: gas.decimal(bid),
    observedAt: '2026-12-29T12:05:00Z',
  })

  // Raw +2.0% price (510) is only +1.796% net after buy+sell fees -> must HOLD, not TP!
  const hold = gas.evaluatePosition(session, 'ZECUSDT', '2026-12-29T12:10:00Z', {}, balances, entry, makeMarket('510'), 'google/gemini-decision-2')
  assert.equal(hold.action, 'HOLD')
  assert.equal(hold.buy_probability, null)
  assert.equal(hold.selected_signal, null)
  assert.equal(hold.trade_fraction, null)
  assert.equal(hold.asset_after, '0.999')
  assert.equal(hold.indicators.exit_trigger, null)
  assert.equal(hold.indicators.net_pnl_percent, 1.7961)
  assert.equal(hold.openrouter_cost_usd, 0)

  // Price 512 -> gross 511.488, sell fee 0.511488, net 510.976512 (+2.1953% net >= +2%) -> TAKE PROFIT
  const tp = gas.evaluatePosition(session, 'ZECUSDT', '2026-12-29T12:10:00Z', {}, balances, entry, makeMarket('512'), 'google/gemini-decision-2')
  assert.equal(tp.action, 'SELL')
  assert.equal(tp.trade_fraction, '1')
  assert.equal(tp.quantity_asset, '0.999')
  assert.equal(tp.asset_after, '0')
  assert.equal(tp.fee_rate, '0.001')
  assert.equal(tp.indicators.exit_trigger, 'take_profit')
  assert.equal(tp.indicators.net_pnl_percent, 2.1953)
  assert.equal(tp.cash_after, '1010.976512')

  // Price 490.5 -> gross 490.0095, sell fee 0.4900095, net 489.5194905 (-2.0961% net <= -2%) -> STOP LOSS
  const sl = gas.evaluatePosition(session, 'ZECUSDT', '2026-12-29T12:10:00Z', {}, balances, entry, makeMarket('490.5'), 'google/gemini-decision-2')
  assert.equal(sl.action, 'SELL')
  assert.equal(sl.trade_fraction, '1')
  assert.equal(sl.asset_after, '0')
  assert.equal(sl.indicators.exit_trigger, 'stop_loss')
  assert.equal(sl.indicators.net_pnl_percent, -2.0961)

  // Asymmetric sell_fee_rate (e.g. Tokocrypto 0.4322%) is honored on exit
  const asymmetric = { ...session, sell_fee_rate: '0.004322' }
  const asymSl = gas.evaluatePosition(asymmetric, 'ZECUSDT', '2026-12-29T12:10:00Z', {}, balances, entry, makeMarket('492.5'), 'google/gemini-decision-2')
  assert.equal(asymSl.action, 'SELL')
  assert.equal(asymSl.fee_rate, '0.004322')
  assert.equal(asymSl.indicators.exit_trigger, 'stop_loss')
})

test('holding branch locks active pair and skips ranking, full candles, and Gemini', () => {
  const gas = sandbox()
  gas.now = Date.parse('2026-12-29T12:05:30Z')
  let inserted = null
  gas.currentSession = () => ({
    id: 'sess-1', timeframe: '5m', initial_cash_usdt: '1000',
    probability_threshold: '0.67', min_trade_fraction: '0.25', max_trade_fraction: '0.50',
    minimum_trade_usdt: '5', fee_rate: '0.001', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
    take_profit_percent: '0.02', stop_loss_percent: '0.02',
  })
  gas.latestRun = () => ({
    symbol: 'ZECUSDT', model_id: 'google/gemini-decision-2-20261215',
    cash_after: '500', asset_after: '0.999', candle_close_at: '2026-12-29T12:05:00Z',
  })
  gas.latestBuyRun = () => ({
    notional_usdt: '500', fill_price: '500', quote_observed_at: '2026-12-29T12:00:00Z',
  })
  gas.rankGainers = () => { throw new Error('Should not rank while holding') }
  gas.candleSnapshot = () => { throw new Error('Should not download 1000 candles while holding') }
  gas.askDecisionModel = () => { throw new Error('Should not call Gemini while holding') }
  gas.latestCandleTime = () => ({
    openTime: Date.parse('2026-12-29T12:05:00Z'),
    closeTime: Date.parse('2026-12-29T12:10:00Z') - 1,
    observedAt: gas.now,
  })
  gas.freshQuote = () => ({
    baseAsset: 'ZEC', bid: gas.decimal('512'), ask: gas.decimal('512.5'), mark: gas.decimal('512.2'),
    observedAt: '2026-12-29T12:05:30Z',
  })
  gas.insertRun = (_props, row) => { inserted = row }

  gas.runPaperTrader()
  assert.ok(inserted)
  assert.equal(inserted.symbol, 'ZECUSDT')
  assert.equal(inserted.action, 'SELL')
  assert.equal(inserted.asset_after, '0')
  assert.equal(inserted.indicators.exit_trigger, 'take_profit')
})

test('flat branch buys with 25%-50% sizing and buy_fee_rate', () => {
  const gas = sandbox()
  const session = {
    id: 'sess-1', probability_threshold: '0.67', min_trade_fraction: '0.25', max_trade_fraction: '0.50',
    minimum_trade_usdt: '5', fee_rate: '0.001', buy_fee_rate: '0.002', sell_fee_rate: '0.004',
  }
  const market = {
    baseAsset: 'SOL', bid: gas.decimal('100'), ask: gas.decimal('100'), mark: gas.decimal('100'),
    filterPrice: gas.decimal('100'), step: gas.decimal('0.01'), minQty: gas.decimal('0.01'),
    maxQty: gas.decimal('10000'), minNotional: gas.decimal('5'), maxNotional: null,
    observedAt: '2026-12-29T12:05:30Z',
  }
  const balances = { cash: gas.decimal('1000'), asset: gas.decimal('0') }
  const answer = { choice: 'BUY', buy: 0.67, sell: 0.33, model: 'google/gemini-decision-2', cost: 0 }
  const row = gas.buildRun(session, '2026-12-29T12:10:00Z', { instrument: 'SOLUSDT' }, balances, answer, market)
  assert.equal(row.action, 'BUY')
  assert.equal(row.trade_fraction, '0.25')
  assert.equal(row.notional_usdt, '250')
  assert.equal(row.fee_rate, '0.002')
  assert.equal(row.fee_asset, 'SOL')
  assert.equal(row.fee_amount, '0.005')
  assert.equal(row.asset_after, '2.495')
  assert.equal(row.cash_after, '750')
})
