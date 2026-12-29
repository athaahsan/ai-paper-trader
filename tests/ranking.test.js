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
  gas.currentSession = () => ({ id: 'test', timeframe: '5m' })
  gas.latestRun = () => ({
    symbol: 'OLDUSDT', cash_after: '900', asset_after: '1', candle_close_at: '2026-12-29T12:05:00Z',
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

test('selectActivePair switches only when #1 leads by at least the relative threshold or active leaves top 100', () => {
  const gas = sandbox()
  const ranked = [
    { symbol: 'STRKUSDT', change_percent: 8.893, market_cap_rank: 98 },
    { symbol: 'SOLUSDT', change_percent: 4.465, market_cap_rank: 7 },
    { symbol: 'ZECUSDT', change_percent: 3.418, market_cap_rank: 11 },
    { symbol: 'NEARUSDT', change_percent: 3.8, market_cap_rank: 26 },
    { symbol: 'ETHUSDT', change_percent: -5, market_cap_rank: 2 },
  ]
  // First run picks #1
  assert.deepEqual({ ...gas.selectActivePair(ranked, null, 0.05) }, {
    symbol: 'STRKUSDT', activeRank: 1, activeChangePercent: 8.893, activeMarketCapRank: 98, relativeLead: 0,
  })
  // #2 trailing by 4.24% (< 5%) stays active
  assert.deepEqual({ ...gas.selectActivePair(ranked, 'SOLUSDT', 0.05) }, {
    symbol: 'SOLUSDT', activeRank: 2, activeChangePercent: 4.465, activeMarketCapRank: 7, relativeLead: 0.0424,
  })
  // #4 outside top 3 but trailing by 4.91% (< 5%) STILL stays active with its rank recorded
  assert.deepEqual({ ...gas.selectActivePair(ranked, 'NEARUSDT', 0.05) }, {
    symbol: 'NEARUSDT', activeRank: 4, activeChangePercent: 3.8, activeMarketCapRank: 26, relativeLead: 0.0491,
  })
  // #5 trailing by 14.62% (>= 5%) switches to #1
  assert.deepEqual({ ...gas.selectActivePair(ranked, 'ETHUSDT', 0.05) }, {
    symbol: 'STRKUSDT', activeRank: 1, activeChangePercent: 8.893, activeMarketCapRank: 98, relativeLead: 0.1462,
  })
  // Exact 5% boundary switches
  const exact = [
    { symbol: 'AAAUSDT', change_percent: 15.5, market_cap_rank: 1 },
    { symbol: 'BBBUSDT', change_percent: 10, market_cap_rank: 2 },
  ]
  assert.equal(gas.selectActivePair(exact, 'BBBUSDT', 0.05).symbol, 'AAAUSDT')
  // Pair dropped out of Top 100 switches immediately with null lead
  assert.deepEqual({ ...gas.selectActivePair(ranked, 'OLDUSDT', 0.05) }, {
    symbol: 'STRKUSDT', activeRank: 1, activeChangePercent: 8.893, activeMarketCapRank: 98, relativeLead: null,
  })
})
