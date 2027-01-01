import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const script = readFileSync(new URL('../gas/Code.gs', import.meta.url), 'utf8')
const coins = Array.from({ length: 100 }, (_, i) => ({
  id: i === 3 ? 'usd-coin' : i === 50 ? 'pax-gold' : 'coin-' + (i + 1),
  market_cap_rank: i + 1, symbol: i === 3 ? 'usdc' : i === 50 ? 'paxg' : 'token' + (i + 1),
}))
const excluded = {
  stablecoins: [{ id: 'usd-coin', symbol: 'usdc' }, { id: 'tether', symbol: 'usdt' }],
  'tokenized-commodities': [{ id: 'pax-gold', symbol: 'paxg' }, { id: 'tether-gold', symbol: 'xaut' }],
}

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

function rank(list, categories = excluded) {
  const changes = { TOKEN101: 90, USDC: 3, PAXG: 2.5, TOKEN100: 2, TOKEN1: 1, TOKEN2: -5 }
  const symbols = Object.keys(changes).map(baseAsset => ({
    baseAsset, symbol: baseAsset + 'USDT', quoteAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: true,
  }))
  const gas = sandbox()
  gas.requestJson = url => {
    if (url.startsWith('https://api.coingecko.com/')) {
      const parsed = new URL(url)
      assert.equal(parsed.searchParams.get('per_page'), '100')
      const category = parsed.searchParams.get('category')
      return category ? categories[category] : list
    }
    if (url.includes('/exchangeInfo')) return { symbols }
    const parsed = new URL(url)
    assert.equal(parsed.pathname, '/api/v3/ticker')
    assert.equal(parsed.searchParams.get('windowSize'), '1d')
    const requested = JSON.parse(parsed.searchParams.get('symbols'))
    assert.ok(!requested.includes('TOKEN101USDT'))
    assert.ok(!requested.includes('USDCUSDT'))
    assert.ok(!requested.includes('PAXGUSDT'))
    return requested.map(symbol => ({
      symbol, priceChangePercent: String(changes[symbol.slice(0, -4)]), quoteVolume: '1',
    }))
  }
  return Array.from(gas.topGainers('demo'), item => ({ ...item }))
}

test('rank only matched top 100 pairs, excluding stablecoins and tokenized commodities', () => {
  assert.deepEqual(rank(coins), [
    { symbol: 'TOKEN100USDT', change_percent: 2, quote_volume_usdt: 1, market_cap_rank: 100 },
    { symbol: 'TOKEN1USDT', change_percent: 1, quote_volume_usdt: 1, market_cap_rank: 1 },
    { symbol: 'TOKEN2USDT', change_percent: -5, quote_volume_usdt: 1, market_cap_rank: 2 },
  ])
})

test('rankGainers filters to Top 20 by 24h quoteVolume before sorting by 24h gain', () => {
  const symbols = []
  const tickerBySym = new Map()
  // Create 25 eligible coins (skipping index 3 = USDC and 50 = PAXG)
  const eligibleCoins = coins.filter(c => c.symbol !== 'usdc' && c.symbol !== 'paxg').slice(0, 25)
  eligibleCoins.forEach((c, idx) => {
    const baseAsset = c.symbol.toUpperCase()
    const symbol = baseAsset + 'USDT'
    symbols.push({ baseAsset, symbol, quoteAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: true })
    if (idx < 20) {
      // Top 20 by volume: $10M to $29M, gains from -2% to +17%
      tickerBySym.set(symbol, {
        symbol,
        quoteVolume: String((10 + idx) * 1_000_000),
        priceChangePercent: String(-2 + idx),
      })
    } else {
      // Low-volume traps (#21-#25): $1M-$5M volume, huge +90% fake pumps!
      tickerBySym.set(symbol, {
        symbol,
        quoteVolume: String((idx - 19) * 1_000_000),
        priceChangePercent: String(90 + idx),
      })
    }
  })

  const gas = sandbox()
  gas.requestJson = url => {
    if (url.startsWith('https://api.coingecko.com/')) {
      const category = new URL(url).searchParams.get('category')
      return category ? excluded[category] : coins
    }
    if (url.includes('/exchangeInfo')) return { symbols }
    const requested = JSON.parse(new URL(url).searchParams.get('symbols'))
    return requested.map(sym => tickerBySym.get(sym))
  }

  const ranked = Array.from(gas.rankGainers('demo'), item => ({ ...item }))
  assert.equal(ranked.length, 20)
  // Highest gain in the Top-20 volume pool must be idx 19 (+17%, $29M) — NOT any +90% low-volume trap!
  assert.equal(ranked[0].change_percent, 17)
  assert.equal(ranked[0].quote_volume_usdt, 29_000_000)
  assert.ok(ranked.every(item => item.quote_volume_usdt >= 10_000_000))
  assert.ok(ranked.every(item => item.change_percent <= 17))
})

test('stop on a partial, ambiguous, or missing excluded category list instead of widening the pool', () => {
  assert.throws(() => rank(coins.slice(1)), /Incomplete/)
  assert.throws(() => rank([...coins.slice(1), coins[1]]), /Invalid/)
  assert.throws(() => rank([...coins.slice(1), { id: 'dup', symbol: 'TOKEN2', market_cap_rank: 1 }]), /Ambiguous/)
  assert.throws(() => rank(coins, { ...excluded, stablecoins: [] }), /Incomplete CoinGecko stablecoins list/)
  assert.throws(() => rank(coins, { ...excluded, 'tokenized-commodities': [] }), /Incomplete CoinGecko tokenized-commodities list/)
})

test('cache validated filtered ranks for an hour and respect Retry-After without using expired data', () => {
  const gas = sandbox()
  let calls = 0
  gas.UrlFetchApp = { fetch(url, options) {
    calls++
    assert.equal(options.headers['x-cg-demo-api-key'], 'demo')
    assert.ok(!url.includes('demo'))
    const category = new URL(url).searchParams.get('category')
    return {
      getResponseCode: () => calls === 4 ? 429 : 200,
      getHeaders: () => ({ 'Retry-After': '600' }),
      getContentText: () => JSON.stringify(category ? excluded[category] : coins),
    }
  } }
  const read = () => gas.topMarketCaps(gas.readSecrets().coinGeckoKey)
  for (let i = 0; i < 12; i++) {
    const map = read()
    assert.equal(map.has('USDC'), false)
    assert.equal(map.has('PAXG'), false)
    assert.equal(map.get('TOKEN1'), 1)
    gas.now += 300000
  }
  assert.equal(calls, 3)
  assert.throws(read, /HTTP 429/)
  gas.now += 300000
  assert.throws(read, /rate limit/)
  assert.equal(calls, 4)
  gas.now += 300000
  assert.equal(read().size, 98)
  assert.equal(calls, 7)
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
    id: 'sess-1', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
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
    minimum_trade_usdt: '5', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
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
    minimum_trade_usdt: '5', buy_fee_rate: '0.002', sell_fee_rate: '0.004',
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

test('mid-5m holding check uses 1 bookTicker call on HOLD, exits immediately on TP, and skips flat minutes locally', () => {
  const gas = sandbox()
  gas.now = Date.parse('2026-12-29T12:01:30Z')
  let sessionReads = 0, bookCalls = 0, markCalls = 0, inserts = []
  let bid = '510'
  let latestRow = {
    symbol: 'ZECUSDT', model_id: 'google/gemini-decision-2-20261215',
    cash_after: '500', asset_after: '0.999', candle_close_at: '2026-12-29T12:05:00Z',
  }
  gas.currentSession = () => {
    sessionReads++
    return {
      id: 'sess-1', timeframe: '5m', initial_cash_usdt: '1000',
      probability_threshold: '0.67', min_trade_fraction: '0.25', max_trade_fraction: '0.50',
      minimum_trade_usdt: '5', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
      take_profit_percent: '0.02', stop_loss_percent: '0.02',
    }
  }
  gas.latestRun = () => latestRow
  gas.latestBuyRun = () => ({
    notional_usdt: '500', fill_price: '500', quote_observed_at: '2026-12-29T12:00:05Z',
  })
  gas.latestCandleTime = () => { throw new Error('Should not fetch klines on mid-5m holding check') }
  gas.rankGainers = () => { throw new Error('Reached flat ranking') }
  gas.freshBookQuote = () => {
    bookCalls++
    return {
      symbol: 'ZECUSDT', baseAsset: 'ZEC', bid: gas.decimal(bid), ask: gas.decimal(bid),
      observedAt: new Date(gas.now).toISOString(),
    }
  }
  gas.freshMarkPrice = () => { markCalls++; return gas.decimal(bid) }
  gas.insertRun = (_props, row) => { inserts.push(row); latestRow = row }

  // 12:01:30 -> +1.7961% net (< 2% TP) -> silent mid-5m HOLD, saves HOLDING_STATE for remaining minutes
  gas.runPaperTrader()
  assert.equal(bookCalls, 1)
  assert.equal(markCalls, 0)
  assert.equal(inserts.length, 0)
  assert.equal(sessionReads, 1)

  // 12:02:00 -> still HOLD -> uses HOLDING_STATE fast-path with 0 Supabase reads and 1 bookTicker call
  gas.now = Date.parse('2026-12-29T12:02:00Z')
  gas.runPaperTrader()
  assert.equal(bookCalls, 2)
  assert.equal(markCalls, 0)
  assert.equal(inserts.length, 0)
  assert.equal(sessionReads, 1)

  // 12:02:30 -> bid jumps to 512 (+2.1953% net >= 2% TP) -> re-verifies live Supabase, reuses book quote, sells!
  gas.now = Date.parse('2026-12-29T12:02:30Z')
  bid = '512'
  gas.runPaperTrader()
  assert.equal(bookCalls, 3)
  assert.equal(markCalls, 1)
  assert.equal(inserts.length, 1)
  assert.equal(inserts[0].action, 'SELL')
  assert.equal(inserts[0].asset_after, '0')
  assert.equal(inserts[0].candle_close_at, '2026-12-29T12:05:00.001Z')
  assert.equal(inserts[0].quote_observed_at, '2026-12-29T12:02:30.000Z')
  assert.equal(inserts[0].indicators.candle_open_at, '2026-12-29T12:00:00.000Z')
  assert.equal(inserts[0].indicators.exit_trigger, 'take_profit')
  assert.equal(gas.PropertiesService.getScriptProperties().getProperty('HOLDING_STATE'), null)

  // 12:03:30 -> now flat inside same 5m window -> FLAT_SKIP_UNTIL returns locally with 0 Supabase reads
  const readsBeforeSkip = sessionReads
  gas.now = Date.parse('2026-12-29T12:03:30Z')
  gas.runPaperTrader()
  assert.equal(sessionReads, readsBeforeSkip)

  // 12:05:30 -> next 5m candle opens -> wakes up flat and proceeds to rankGainers
  gas.now = Date.parse('2026-12-29T12:05:30Z')
  assert.throws(() => gas.runPaperTrader(), /Reached flat ranking/)
})

test('cached HOLDING_STATE TP trigger re-verifies live Supabase and cancels sell if TP was raised', () => {
  const gas = sandbox()
  gas.now = Date.parse('2026-12-29T12:02:00Z')
  const props = gas.PropertiesService.getScriptProperties()
  // Cached state still has old 2% TP, while live Supabase was raised to 5% TP.
  gas.saveHoldingState(props,
    { id: 'sess-1', sell_fee_rate: '0.001', take_profit_percent: '0.02', trailing_stop_percent: '0', stop_loss_percent: '0.02' },
    'ZECUSDT', '2026-12-29T12:00:05Z', '0.999', '500', '500', null, Date.parse('2026-12-29T12:05:00Z'))
  let inserts = 0, bookCalls = 0
  gas.currentSession = () => ({
    id: 'sess-1', timeframe: '5m', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
    take_profit_percent: '0.05', stop_loss_percent: '0.02',
  })
  gas.latestRun = () => ({
    symbol: 'ZECUSDT', model_id: 'google/gemini-decision-2-20261215',
    cash_after: '500', asset_after: '0.999', candle_close_at: '2026-12-29T12:05:00Z',
  })
  gas.latestBuyRun = () => ({
    notional_usdt: '500', fill_price: '500', quote_observed_at: '2026-12-29T12:00:05Z',
  })
  gas.freshBookQuote = () => {
    bookCalls++
    return {
      symbol: 'ZECUSDT', baseAsset: 'ZEC', bid: gas.decimal('512'), ask: gas.decimal('512'),
      observedAt: new Date(gas.now).toISOString(),
    }
  }
  gas.insertRun = () => { inserts++ }

  gas.runPaperTrader()
  assert.equal(bookCalls, 1) // Reused prefetched quote; did not re-fetch bookTicker.
  assert.equal(inserts, 0)   // Live 5% TP not reached -> did NOT sell!
  assert.equal(JSON.parse(props.getProperty('HOLDING_STATE')).tp, '0.05') // Refreshed cache with new 5% TP.
})

test('mid-5m holding quote failure does not write an ERROR row and far-future FLAT_SKIP_UNTIL is ignored', () => {
  const gas = sandbox()
  gas.now = Date.parse('2026-12-29T12:01:30Z')
  const props = gas.PropertiesService.getScriptProperties()
  // Corrupt far-future timestamp (> 5m away) must be ignored so the bot cannot get stuck.
  props.setProperty('FLAT_SKIP_UNTIL', String(gas.now + 3600000))
  assert.equal(gas.shouldSkipFlat(props), false)

  let inserts = 0
  gas.currentSession = () => ({
    id: 'sess-1', timeframe: '5m', take_profit_percent: '0.02', stop_loss_percent: '0.02',
    buy_fee_rate: '0.001', sell_fee_rate: '0.001',
  })
  gas.latestRun = () => ({
    symbol: 'ZECUSDT', model_id: 'google/gemini-decision-2-20261215',
    cash_after: '500', asset_after: '0.999', candle_close_at: '2026-12-29T12:05:00Z',
  })
  gas.latestBuyRun = () => ({
    notional_usdt: '500', fill_price: '500', quote_observed_at: '2026-12-29T12:00:05Z',
  })
  gas.freshBookQuote = () => { throw new Error('Remote API HTTP 418: IP banned') }
  gas.insertRun = () => { inserts++ }

  assert.throws(() => gas.runPaperTrader(), /HTTP 418/)
  assert.equal(inserts, 0)
})

test('trailing TP arms at +2% net, rides peaks across 1m/5m rollover, and exits on 1% pullback', () => {
  const gas = sandbox()
  const props = gas.PropertiesService.getScriptProperties()
  const inserts = []
  let bid = '513' // +2.39% net -> arms trailing at +2%
  let latestRow = {
    symbol: 'ZECUSDT', action: 'BUY', model_id: 'google/gemini-decision-2-20261215',
    cash_after: '500', asset_after: '0.999', candle_close_at: '2026-12-29T12:05:00Z',
  }
  const session = {
    id: 'sess-1', timeframe: '5m', initial_cash_usdt: '1000',
    probability_threshold: '0.73', min_trade_fraction: '0.50', max_trade_fraction: '0.75',
    minimum_trade_usdt: '5', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
    take_profit_percent: '0.02', trailing_stop_percent: '0.01', stop_loss_percent: '0.02',
  }
  gas.currentSession = () => session
  gas.latestRun = () => latestRow
  gas.latestBuyRun = () => ({
    notional_usdt: '500', fill_price: '500', quote_observed_at: '2026-12-29T12:00:05Z',
  })
  gas.latestCandleTime = () => ({
    openTime: Date.parse('2026-12-29T12:05:00Z'),
    closeTime: Date.parse('2026-12-29T12:10:00Z') - 1,
    observedAt: gas.now,
  })
  gas.freshBookQuote = () => ({
    symbol: 'ZECUSDT', baseAsset: 'ZEC', bid: gas.decimal(bid), ask: gas.decimal(bid),
    observedAt: new Date(gas.now).toISOString(),
  })
  gas.freshMarkPrice = () => gas.decimal(bid)
  gas.insertRun = (_props, row) => {
    inserts.push(row)
    latestRow = {
      symbol: row.symbol, action: row.action, model_id: row.model_id,
      cash_after: row.cash_after, asset_after: row.asset_after, candle_close_at: row.candle_close_at,
      peak_net_pnl_usdt: row.indicators?.peak_net_pnl_usdt ?? null,
      entry_at: row.indicators?.entry_at ?? null,
    }
  }

  // 12:01:00 -> +2.39% net -> arms trailing (floor +1.39%), does NOT sell yet!
  gas.now = Date.parse('2026-12-29T12:01:00Z')
  gas.runPaperTrader()
  assert.equal(inserts.length, 0)

  // 12:02:00 -> spikes to 530 (+5.79% net) -> updates local HOLDING_STATE peak (floor +4.79%)
  gas.now = Date.parse('2026-12-29T12:02:00Z')
  bid = '530'
  gas.runPaperTrader()
  assert.equal(inserts.length, 0)
  const cached = JSON.parse(props.getProperty('HOLDING_STATE'))
  assert.ok(Number(cached.peakNetPnlUsdt) > 28)

  // 12:05:05 -> 5m boundary rollover: HOLDING_STATE expired, price dipped to 526 (+4.99% net > +4.79% floor)
  // Peak (+5.79%) MUST survive rollover and persist to Supabase HOLD row!
  gas.now = Date.parse('2026-12-29T12:05:05Z')
  bid = '526'
  gas.runPaperTrader()
  assert.equal(inserts.length, 1)
  assert.equal(inserts[0].action, 'HOLD')
  assert.equal(inserts[0].indicators.trailing_armed, true)
  assert.ok(inserts[0].indicators.peak_net_pnl_percent > 5.7)
  assert.ok(inserts[0].indicators.trailing_floor_percent > 4.7)

  // 12:06:00 -> pulls back to 524 (+4.59% net <= +4.79% floor) -> exits 100% as take_profit!
  gas.now = Date.parse('2026-12-29T12:06:00Z')
  bid = '524'
  gas.runPaperTrader()
  assert.equal(inserts.length, 2)
  assert.equal(inserts[1].action, 'SELL')
  assert.equal(inserts[1].asset_after, '0')
  assert.equal(inserts[1].indicators.exit_trigger, 'take_profit')
  assert.ok(inserts[1].indicators.net_pnl_percent > 4.5)
})

test('trailing TP flash-crash below breakeven after arming exits as stop_loss', () => {
  const gas = sandbox()
  const session = {
    id: 'sess-1', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
    take_profit_percent: '0.02', trailing_stop_percent: '0.01', stop_loss_percent: '0.02',
  }
  const balances = { cash: gas.decimal('500'), asset: gas.decimal('0.999') }
  const entry = { notional_usdt: '500', fill_price: '500', quote_observed_at: '2026-12-29T12:00:00Z' }
  // Previously peaked at +$12 (+2.4%, armed), then flash-crashed to 495 (-1.2% net)
  const check = gas.positionCheck(session, balances, entry, gas.decimal('495'), gas.decimal('12'))
  assert.equal(check.trailingArmed, true)
  assert.equal(check.trigger, 'stop_loss')
})

test('MTF ensemble prunes low 5m scores, sends 15m context when qualifying, and blends 2/3 + 1/3', () => {
  const gas = sandbox()
  // At 72% threshold, 2/3 * x + 1/3 * 1 >= 0.72 requires x >= 0.58
  assert.equal(gas.shouldConfirmHigherTimeframe(0.57, 0.72), false)
  assert.equal(gas.shouldConfirmHigherTimeframe(0.58, 0.72), true)

  const blended = gas.blendDecisionAnswers(
    { choice: 'BUY', buy: 0.74, sell: 0.26, model: 'google/gemini-decision-2', cost: 0.001 },
    { choice: 'SELL', buy: 0.48, sell: 0.52, model: 'google/gemini-decision-2', cost: 0.002 }
  )
  assert.ok(Math.abs(blended.buy - (2 * 0.74 + 0.48) / 3) < 1e-12)
  assert.ok(Math.abs(blended.buy + blended.sell - 1) < 1e-12)
  assert.equal(blended.choice, 'BUY')
  assert.equal(blended.cost, 0.003)

  // Verify askDecisionModel uses indicators.timeframe ('15m') in prompt context
  let sentBody = null
  gas.requestJson = (_url, opts) => {
    sentBody = JSON.parse(opts.payload)
    return {
      model: 'google/gemini-decision-2',
      usage: { cost: 0 },
      answers: { trade: { type: 'choice', choice: 'BUY', probabilities: { BUY: 0.76, SELL: 0.24 } } },
    }
  }
  const res15 = gas.askDecisionModel({ openRouterKey: 'k' }, { instrument: 'ATOMUSDT', timeframe: '15m' })
  assert.equal(res15.buy, 0.76)
  assert.match(sentBody.state.context, /15m Binance ATOMUSDT spot candles/)
  assert.equal(sentBody.state.indicators.timeframe, '15m')
})

test('flat runPaperTrader blocks ATOM-style trap when 15m disagrees and skips 15m when 5m is low', () => {
  const makeBars = (count, stepMs, startMs) => Array.from({ length: count }, (_, i) => {
    const openTime = startMs + i * stepMs
    const p = 1 + i * 0.001
    return { openTime, closeTime: openTime + stepMs - 1, high: p + 0.002, low: p - 0.002, close: p }
  })

  function runScenario(buy5m, buy15m) {
    const gas = sandbox()
    gas.now = Date.parse('2026-12-31T09:45:10Z')
    const snapTfs = []
    const modelTfs = []
    const inserts = []
    gas.currentSession = () => ({
      id: 'sess-v3', timeframe: '5m', initial_cash_usdt: '1000',
      probability_threshold: '0.72', min_trade_fraction: '0.50', max_trade_fraction: '0.75',
      minimum_trade_usdt: '5', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
      take_profit_percent: '0.02', trailing_stop_percent: '0.01', stop_loss_percent: '0.02',
    })
    gas.latestRun = () => null
    gas.rankGainers = () => [{ symbol: 'ATOMUSDT', changePercent: 9.5 }]
    gas.candleSnapshot = (_symbol, tf) => {
      const actual = tf || '5m'
      snapTfs.push(actual)
      const step = actual === '15m' ? 900000 : 300000
      const count = actual === '15m' ? 200 : 300
      const open = Math.floor(gas.now / step) * step
      return { bars: makeBars(count, step, open - (count - 1) * step), observedAt: gas.now }
    }
    gas.askDecisionModel = (_props, ind) => {
      modelTfs.push(ind.timeframe)
      const b = ind.timeframe === '15m' ? buy15m : buy5m
      return { choice: b >= 0.5 ? 'BUY' : 'SELL', buy: b, sell: 1 - b, model: 'google/gemini-decision-2', cost: 0 }
    }
    gas.freshMarket = () => ({
      baseAsset: 'ATOM', bid: gas.decimal('1.01'), ask: gas.decimal('1.012'), mark: gas.decimal('1.011'),
      filterPrice: gas.decimal('1.011'), step: gas.decimal('0.01'), minQty: gas.decimal('0.01'),
      maxQty: gas.decimal('100000'), minNotional: gas.decimal('5'), maxNotional: null,
      observedAt: new Date(gas.now).toISOString(),
    })
    gas.insertRun = (_props, row) => inserts.push(row)
    gas.runPaperTrader()
    return { snapTfs, modelTfs, row: inserts[0] }
  }

  // Case 1: 5m = 73.6% + 15m = 47.3% -> blended 64.8% < 72% -> HOLD!
  const trap = runScenario(0.736, 0.473)
  assert.deepEqual(trap.snapTfs, ['5m', '15m'])
  assert.deepEqual(trap.modelTfs, ['5m', '15m'])
  assert.equal(trap.row.action, 'HOLD')
  assert.equal(trap.row.indicators.mtf_checked, true)
  assert.equal(trap.row.indicators.buy_probability_5m, 0.736)
  assert.equal(trap.row.indicators.buy_probability_15m, 0.473)
  assert.equal(trap.row.indicators.mtf_indicators.timeframe, '15m')
  assert.equal(trap.row.indicators.mtf_indicators.instrument, 'ATOMUSDT')

  // Case 2: 5m = 71.1% + 15m = 77.6% -> blended 73.3% >= 72% -> BUY!
  const aligned = runScenario(0.711, 0.776)
  assert.equal(aligned.row.action, 'BUY')
  assert.equal(aligned.row.indicators.mtf_checked, true)

  // Case 3: 5m = 45% (< 58% pruning floor) -> skips 15m completely!
  const pruned = runScenario(0.45, 0.99)
  assert.deepEqual(pruned.snapTfs, ['5m'])
  assert.deepEqual(pruned.modelTfs, ['5m'])
  assert.equal(pruned.row.action, 'HOLD')
  assert.equal(pruned.row.indicators.mtf_checked, false)
  assert.equal(pruned.row.indicators.buy_probability_15m, null)
})

test('flat Top-3 parallel scan evaluates #1/#2/#3, prunes weak 5m, buys #2 when highest >= 75%, and sums AI cost', () => {
  const makeBars = (count, stepMs, startMs) => Array.from({ length: count }, (_, i) => {
    const openTime = startMs + i * stepMs
    const p = 10 + i * 0.01
    return { openTime, closeTime: openTime + stepMs - 1, high: p + 0.02, low: p - 0.02, close: p }
  })

  const gas = sandbox()
  gas.now = Date.parse('2026-12-31T10:00:10Z')
  const snapsCalled = []
  const modelCalls = []
  const inserts = []
  const scores = {
    'PUMPUSDT:5m': 0.52, // Below 62.5% floor at 75% threshold -> 15m skipped!
    'HYPEUSDT:5m': 0.78, 'HYPEUSDT:15m': 0.76, // Blended = 77.33% >= 75% -> WINNER!
    'TAOUSDT:5m': 0.66, 'TAOUSDT:15m': 0.50,   // Blended = 60.67% -> loses to HYPE
  }

  gas.currentSession = () => ({
    id: 'sess-v31', timeframe: '5m', initial_cash_usdt: '1000',
    probability_threshold: '0.75', min_trade_fraction: '0.50', max_trade_fraction: '0.75',
    minimum_trade_usdt: '5', buy_fee_rate: '0.001', sell_fee_rate: '0.001',
    take_profit_percent: '0.02', trailing_stop_percent: '0.01', stop_loss_percent: '0.02',
  })
  gas.latestRun = () => null
  gas.rankGainers = () => [
    { symbol: 'PUMPUSDT', change_percent: 12.4, quote_volume_usdt: 50_000_000, market_cap_rank: 45 },
    { symbol: 'HYPEUSDT', change_percent: 8.1, quote_volume_usdt: 60_000_000, market_cap_rank: 18 },
    { symbol: 'TAOUSDT', change_percent: 5.2, quote_volume_usdt: 30_000_000, market_cap_rank: 32 },
  ]
  gas.candleSnapshot = (symbol, tf) => {
    const actual = tf || '5m'
    snapsCalled.push(`${symbol}:${actual}`)
    const step = actual === '15m' ? 900000 : 300000
    const count = actual === '15m' ? 200 : 300
    const open = Math.floor(gas.now / step) * step
    return { bars: makeBars(count, step, open - (count - 1) * step), observedAt: gas.now }
  }
  gas.askDecisionModel = (_props, ind) => {
    const key = `${ind.instrument}:${ind.timeframe}`
    modelCalls.push(key)
    const b = scores[key]
    return { choice: b >= 0.5 ? 'BUY' : 'SELL', buy: b, sell: 1 - b, model: 'google/gemini-decision-2', cost: 0.001 }
  }
  gas.freshMarket = sym => ({
    baseAsset: sym.slice(0, -4), bid: gas.decimal('20'), ask: gas.decimal('20.02'), mark: gas.decimal('20.01'),
    filterPrice: gas.decimal('20.01'), step: gas.decimal('0.01'), minQty: gas.decimal('0.01'),
    maxQty: gas.decimal('100000'), minNotional: gas.decimal('5'), maxNotional: null,
    observedAt: new Date(gas.now).toISOString(),
  })
  gas.insertRun = (_props, row) => inserts.push(row)

  gas.runPaperTrader()
  assert.deepEqual(snapsCalled, [
    'PUMPUSDT:5m', 'HYPEUSDT:5m', 'TAOUSDT:5m',
    'HYPEUSDT:15m', 'TAOUSDT:15m',
  ])
  assert.deepEqual(modelCalls, [
    'PUMPUSDT:5m', 'HYPEUSDT:5m', 'TAOUSDT:5m',
    'HYPEUSDT:15m', 'TAOUSDT:15m',
  ])
  assert.equal(inserts.length, 1)
  const row = inserts[0]
  assert.equal(row.symbol, 'HYPEUSDT')
  assert.equal(row.action, 'BUY')
  assert.ok(Math.abs(row.openrouter_cost_usd - 0.005) < 1e-12)
  assert.equal(row.indicators.top_gainers_volume_pool, 20)
  assert.equal(row.indicators.top_gainers.length, 3)
  assert.equal(row.indicators.top_gainers[0].symbol, 'PUMPUSDT')
  assert.equal(row.indicators.top_gainers[0].mtf_checked, false)
  assert.equal(row.indicators.top_gainers[0].buy_probability, 0.52)
  assert.equal(row.indicators.top_gainers[1].symbol, 'HYPEUSDT')
  assert.equal(row.indicators.top_gainers[1].mtf_checked, true)
  assert.equal(row.indicators.top_gainers[1].buy_probability_5m, 0.78)
  assert.equal(row.indicators.top_gainers[1].buy_probability_15m, 0.76)
  assert.equal(row.indicators.top_gainers[1].quote_volume_usdt, 60_000_000)
  assert.equal(row.indicators.top_gainers[2].symbol, 'TAOUSDT')
  assert.equal(row.indicators.top_gainers[2].mtf_checked, true)
})

test('candleSnapshotsBatch and askDecisionModelsBatch use UrlFetchApp.fetchAll in parallel', () => {
  const gas = sandbox()
  gas.now = Date.parse('2026-12-31T10:05:10Z')
  const open = Date.parse('2026-12-31T10:05:00Z')
  const rawBars = Array.from({ length: 300 }, (_, i) => {
    const start = open - (299 - i) * 300000
    return [start, '10', '11', '9', '10.5', '100', start + 299999]
  })
  const fetchAllCalls = []
  gas.UrlFetchApp = {
    fetch() { throw new Error('Should use fetchAll for multi-request batches') },
    fetchAll(reqs) {
      fetchAllCalls.push(reqs.length)
      return reqs.map(req => ({
        getResponseCode: () => 200,
        getHeaders: () => ({}),
        getContentText: () => req.url.includes('/klines')
          ? JSON.stringify(rawBars)
          : JSON.stringify({
              model: 'google/gemini-decision-2',
              usage: { cost: 0 },
              answers: { trade: { type: 'choice', choice: 'BUY', probabilities: { BUY: 0.71, SELL: 0.29 } } },
            }),
      }))
    },
  }

  const snaps = gas.candleSnapshotsBatch(['PUMPUSDT', 'HYPEUSDT', 'TAOUSDT'], '5m')
  assert.equal(snaps.every(s => s.ok && s.data.bars.length === 300), true)
  const answers = gas.askDecisionModelsBatch({ openRouterKey: 'k' }, [
    { instrument: 'PUMPUSDT', timeframe: '5m' },
    { instrument: 'HYPEUSDT', timeframe: '5m' },
    { instrument: 'TAOUSDT', timeframe: '5m' },
  ])
  assert.equal(answers.every(a => a.ok && a.data.buy === 0.71), true)
  assert.deepEqual(fetchAllCalls, [3, 3])
})
