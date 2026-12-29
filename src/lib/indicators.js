// Mirror gas/Code.gs on chart OHLC data. Tests compare the computed series with GAS.
function calculateEMA(closes, span) {
  const alpha = 2 / (span + 1)
  const ema = []
  closes.forEach((price, i) => {
    if (i === 0) {
      ema.push(price)
    } else {
      ema.push(alpha * price + (1 - alpha) * ema[i - 1])
    }
  })
  return ema
}

// TradingView's ta.rma starts with the SMA of the first `period` non-null values.
function calculateRMA(values, period) {
  const result = new Array(values.length).fill(null)
  const alpha = 1 / period
  let count = 0, sum = 0, average = null
  for (let i = 0; i < values.length; i++) {
    const value = values[i]
    if (value === null) continue
    if (average === null) {
      sum += value
      count++
      if (count === period) average = sum / period
    } else {
      average = alpha * value + (1 - alpha) * average
    }
    result[i] = average
  }
  return result
}

function calculateRSI(closes, period) {
  const rsi = new Array(closes.length).fill(null)
  const gains = new Array(closes.length).fill(null)
  const losses = new Array(closes.length).fill(null)
  for (let i = 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1]
    gains[i] = Math.max(change, 0)
    losses[i] = -Math.min(change, 0)
  }
  const up = calculateRMA(gains, period)
  const down = calculateRMA(losses, period)
  for (let i = period; i < closes.length; i++) {
    rsi[i] = down[i] === 0 ? 100 : up[i] === 0 ? 0 :
      100 - 100 / (1 + up[i] / down[i])
  }
  return rsi
}

function calculateMACD(closes, fast, slow, signal) {
  const emaFast = calculateEMA(closes, fast)
  const emaSlow = calculateEMA(closes, slow)
  const macdLine = emaFast.map((v, i) => v - emaSlow[i])
  const signalLine = calculateEMA(macdLine, signal)
  const histogram = macdLine.map((v, i) => v - signalLine[i])
  return { macdLine, signalLine, histogram }
}

function calculateBollingerBands(closes, period = 20, multiplier = 2) {
  if (closes.length < period) {
    return null
  }

  const sample = closes.slice(-period)

  const middle =
    sample.reduce((sum, value) => sum + value, 0) / period

  const variance =
    sample.reduce(
      (sum, value) => sum + Math.pow(value - middle, 2),
      0
    ) / period

  const standardDeviation = Math.sqrt(variance)

  const upper = middle + multiplier * standardDeviation
  const lower = middle - multiplier * standardDeviation

  return { middle, upper, lower }
}

function calculateADX(highs, lows, closes, period) {
  const n = closes.length
  const plusDM = new Array(n).fill(null)
  const minusDM = new Array(n).fill(null)
  const tr = new Array(n).fill(null)

  for (let i = 1; i < n; i++) {
    const upMove = highs[i] - highs[i - 1]
    const downMove = lows[i - 1] - lows[i]
    plusDM[i] = (upMove > downMove && upMove > 0) ? upMove : 0
    minusDM[i] = (downMove > upMove && downMove > 0) ? downMove : 0

    const tr1 = highs[i] - lows[i]
    const tr2 = Math.abs(highs[i] - closes[i - 1])
    const tr3 = Math.abs(lows[i] - closes[i - 1])
    tr[i] = Math.max(tr1, tr2, tr3)
  }

  const atr = calculateRMA(tr, period)
  const smoothedPlus = calculateRMA(plusDM, period)
  const smoothedMinus = calculateRMA(minusDM, period)
  const plusDI = new Array(n).fill(null)
  const minusDI = new Array(n).fill(null)
  const dx = new Array(n).fill(null)
  let lastPlus = null, lastMinus = null
  for (let i = period; i < n; i++) {
    // TradingView's DMI uses fixnan for DI and 1 when their sum is zero.
    const nextPlus = 100 * smoothedPlus[i] / atr[i]
    const nextMinus = 100 * smoothedMinus[i] / atr[i]
    if (Number.isFinite(nextPlus)) lastPlus = nextPlus
    if (Number.isFinite(nextMinus)) lastMinus = nextMinus
    plusDI[i] = lastPlus
    minusDI[i] = lastMinus
    if (lastPlus === null || lastMinus === null) continue
    const sum = lastPlus + lastMinus
    dx[i] = Math.abs(lastPlus - lastMinus) / (sum === 0 ? 1 : sum)
  }
  const adxArr = calculateRMA(dx, period).map(value =>
    value === null ? null : 100 * value)
  return { adx: adxArr, plusDI, minusDI }
}

export function indicatorSeries(bars, enabled) {
  const closes = bars.map(bar => bar.close)
  const series = {}
  for (const period of [20, 50, 100]) {
    if (enabled['ema' + period]) series['ema' + period] = calculateEMA(closes, period)
  }
  if (enabled.bands) {
    const bands = closes.map((_, i) => i < 19 ? null : calculateBollingerBands(closes.slice(i - 19, i + 1)))
    for (const key of ['upper', 'middle', 'lower']) series[key] = bands.map(band => band?.[key])
  }
  if (enabled.rsi) series.rsi = calculateRSI(closes, 14)
  if (enabled.macd) Object.assign(series, calculateMACD(closes, 12, 26, 9))
  if (enabled.adx) Object.assign(series, calculateADX(bars.map(b => b.high), bars.map(b => b.low), closes, 14))
  return series
}

