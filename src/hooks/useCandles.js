import { useEffect, useState } from 'react'
import { intervals, mergeCandles, parseCandles } from '../lib/candles'

// The caller keys this component by pair, interval and historical window.
export function useCandles(symbol, interval, endTime) {
  const [feed, setFeed] = useState({ bars: [], error: null })
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let bars = [], timer, busy = false, failures = 0, nextAttempt = 0
    async function refresh() {
      if (busy || document.hidden || controller.signal.aborted) return
      clearTimeout(timer)
      if (nextAttempt > Date.now()) {
        timer = setTimeout(refresh, nextAttempt - Date.now())
        return
      }
      busy = true
      let delay = 10000
      try {
        const last = bars.at(-1)
        const partial = last && Date.now() - last.time * 1000 < intervals[interval] * 2000
        const params = new URLSearchParams({ symbol, interval, limit: partial ? '3' : '1000' })
        if (endTime) params.set('endTime', endTime)
        const response = await fetch('https://data-api.binance.vision/api/v3/klines?' + params, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        })
        if (!response.ok) {
          delay = Math.max(delay, (Number(response.headers.get('Retry-After')) || 0) * 1000)
          throw new Error('Binance HTTP ' + response.status)
        }
        const batch = parseCandles(await response.json())
        if (controller.signal.aborted) return
        if (!endTime && (batch.at(-1).time + intervals[interval]) * 1000 < Date.now() - 10000) {
          throw new Error('Waiting for a current candle')
        }
        bars = partial ? mergeCandles(bars, batch) : batch
        setFeed({ bars, error: null })
        failures = 0
      } catch (error) {
        if (controller.signal.aborted) return
        delay = Math.max(delay, Math.min(120000, 10000 * 2 ** ++failures))
        setFeed(previous => ({ ...previous, error: error.message }))
      } finally {
        busy = false
        if (!controller.signal.aborted && (!endTime || !bars.length)) {
          nextAttempt = failures ? Date.now() + delay : 0
          timer = setTimeout(refresh, delay)
        }
      }
    }
    function resume() { if (!endTime || !bars.length) void refresh() }
    void refresh()
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
    }
  }, [symbol, interval, endTime, retry])
  return { ...feed, retry: () => setRetry(n => n + 1) }
}
