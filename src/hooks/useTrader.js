import { useEffect, useRef, useState } from 'react'
import { supabase, SESSION_TABLE, RUN_TABLE, configurationError } from '../lib/supabase'
import { chartSymbolFor, costTotals, number } from '../lib/portfolio'

const sessionFields = 'id,name,started_at,timeframe,quote_currency,initial_cash_usdt,probability_threshold,min_trade_fraction,max_trade_fraction,minimum_trade_usdt,buy_fee_rate,sell_fee_rate,take_profit_percent,trailing_stop_percent,stop_loss_percent'
const runFields = 'id,session_id,symbol,rotation,candle_close_at,recorded_at,model_id,indicators,buy_probability,sell_probability,selected_signal,action,market,mark_price,quote_observed_at,cash_before,asset_before,cash_after,asset_after,trade_fraction,skip_reason,error_code,fill_price,quantity_asset,notional_usdt,fee_rate,fee_asset,fee_amount,fee_equivalent_usdt,openrouter_cost_usd'
const ledgerFields = 'id,candle_close_at,recorded_at,quote_observed_at,symbol,rotation,action,selected_signal,buy_probability,sell_probability,fill_price,quantity_asset,skip_reason,fee_equivalent_usdt,openrouter_cost_usd,exit_trigger:indicators->>exit_trigger,net_pnl_percent:indicators->>net_pnl_percent,binance_price_usdt:indicators->>binance_price_usdt,implied_usdt_idr:indicators->>implied_usdt_idr'
const initial = { session: null, latest: null, lastMark: null, runs: [], costs: null, totalInRange: 0, syncedAt: null, loading: true, error: null }

function checked(result) {
  if (result.error) throw new Error(result.error.message)
  return result.data
}

async function sessionLedger(sessionId, latest, signal, cache) {
  if (!latest) return { costs: costTotals([]), events: [] }
  // Costs and chart markers span the session, independent of the journal range.
  // Reuse the same snapshot between inserts instead of polling the full history.
  if (cache.current?.id === latest.id) return cache.current
  // Bound this snapshot to the latest run so a new insert cannot shift pages.
  const result = await supabase.from(RUN_TABLE).select(ledgerFields, { count: 'exact' })
    .eq('session_id', sessionId).lte('candle_close_at', latest.candle_close_at)
    .order('candle_close_at', { ascending: false }).limit(500).abortSignal(signal)
  const rows = checked(result)
  const total = result.count ?? rows.length
  while (rows.length < total) {
    const page = checked(await supabase.from(RUN_TABLE).select(ledgerFields)
      .eq('session_id', sessionId).lt('candle_close_at', rows[rows.length - 1].candle_close_at)
      .order('candle_close_at', { ascending: false }).limit(500).abortSignal(signal))
    if (!page.length) throw new Error('Session costs changed while loading. Refresh to retry.')
    rows.push(...page)
  }
  const ledger = { id: latest.id, costs: costTotals(rows), events: rows }
  if (!signal.aborted) cache.current = ledger
  return ledger
}

export function useTrader(hours) {
  const [data, setData] = useState(initial)
  const [connection, setConnection] = useState('connecting')
  const [refreshing, setRefreshing] = useState(false)
  const [nonce, setNonce] = useState(0)
  const ledger = useRef(null)

  useEffect(() => {
    if (!supabase) return
    let alive = true, busy = false, scheduled = false
    const controller = new AbortController()
    async function refresh() {
      if (!alive) return
      if (busy) { scheduled = true; return }
      busy = true
      setRefreshing(true)
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
        const sessions = checked(await supabase.from(SESSION_TABLE).select(sessionFields)
          .order('started_at', { ascending: false }).order('id', { ascending: false }).limit(1).abortSignal(signal))
        const session = sessions[0]
        if (!session) {
          if (alive) setData({ ...initial, loading: false, syncedAt: Date.now(), hours })
          return
        }
        const since = new Date(Date.now() - hours * 3600000).toISOString()
        const [latestResult, rangeResult] = await Promise.all([
          supabase.from(RUN_TABLE).select(runFields).eq('session_id', session.id).order('candle_close_at', { ascending: false }).limit(1).abortSignal(signal),
          supabase.from(RUN_TABLE).select(runFields, { count: 'exact' }).eq('session_id', session.id).gte('recorded_at', since).order('candle_close_at', { ascending: false }).range(0, 499).abortSignal(signal),
        ])
        const latest = checked(latestResult)[0] || null
        // A failed run may lack a mark. A prior pair's price is never a fallback.
        let lastMark = latest
        if (latest?.symbol && latest.mark_price == null && Number(latest.asset_after) > 0) {
          const marks = checked(await supabase.from(RUN_TABLE)
            .select('symbol,mark_price,quote_observed_at,recorded_at')
            .eq('session_id', session.id).eq('symbol', latest.symbol)
            .lte('candle_close_at', latest.candle_close_at).not('mark_price', 'is', null)
            .order('candle_close_at', { ascending: false }).limit(1).abortSignal(signal))
          lastMark = marks[0] || null
        }
        const runs = checked(rangeResult)
        const totalInRange = rangeResult.count ?? runs.length
        const { costs, events } = await sessionLedger(session.id, latest, signal, ledger)
        while (runs.length < Math.min(totalInRange, 5000)) {
          const page = checked(await supabase.from(RUN_TABLE).select(runFields)
            .eq('session_id', session.id).gte('recorded_at', since)
            .lt('candle_close_at', runs[runs.length - 1].candle_close_at)
            .order('candle_close_at', { ascending: false }).limit(500).abortSignal(signal))
          if (!page.length) break
          runs.push(...page)
        }
        if (alive) setData({ session, latest, lastMark, runs, costs, events, totalInRange, syncedAt: Date.now(), loading: false, error: null, hours })
      } catch (error) {
        if (alive) setData(previous => ({ ...previous, loading: false, error: error.message || 'Unable to load trading data.' }))
      } finally {
        busy = false
        if (alive) setRefreshing(false)
        if (scheduled && alive) { scheduled = false; void refresh() }
      }
    }
    function onVisible() { if (document.visibilityState === 'visible') void refresh() }
    void refresh()
    const interval = setInterval(onVisible, 30000)
    const channel = supabase.channel(`trader-dashboard-${hours}-${nonce}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: SESSION_TABLE }, () => void refresh())
      .on('postgres_changes', { event: '*', schema: 'public', table: RUN_TABLE }, () => {
        ledger.current = null
        void refresh()
      })
      .subscribe(status => {
        if (!alive) return
        setConnection(status === 'SUBSCRIBED' ? 'realtime' : status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED' ? 'polling' : 'connecting')
        if (status === 'SUBSCRIBED') void refresh()
      })
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onVisible)
    return () => {
      alive = false
      controller.abort()
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onVisible)
      void supabase.removeChannel(channel)
    }
  }, [hours, nonce])

  return { ...data, loading: !configurationError && data.loading, connection, refreshing,
    configured: !configurationError, configurationError, refresh: () => {
      ledger.current = null
      setNonce(value => value + 1)
    } }
}

export function useMarket(symbol, impliedRate = null) {
  const [market, setMarket] = useState({ quote: null, error: null })
  useEffect(() => {
    if (!symbol) return
    let alive = true, busy = false
    const controller = new AbortController()
    const isIdr = symbol.endsWith('_IDR')
    const binanceSym = chartSymbolFor(symbol)
    async function refresh() {
      if (busy || document.visibilityState === 'hidden') return
      busy = true
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
        if (isIdr) {
          const [depthRes, tickerRes] = await Promise.allSettled([
            fetch(`/api/tokocrypto/market/depth?symbol=${encodeURIComponent(symbol)}&limit=5`, { signal }),
            fetch(`https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(binanceSym)}`, { signal }),
          ])
          let change = null, highUsd = null, lowUsd = null, priceUsd = null
          if (tickerRes.status === 'fulfilled' && tickerRes.value.ok) {
            const t = await tickerRes.value.json()
            priceUsd = number(t.lastPrice)
            change = number(t.priceChangePercent)
            highUsd = number(t.highPrice)
            lowUsd = number(t.lowPrice)
          }
          let bid = null, ask = null, price = null, spreadPct = null, estimated = false
          if (depthRes.status === 'fulfilled' && depthRes.value.ok) {
            const d = await depthRes.value.json()
            const b0 = number(d?.data?.bids?.[0]?.[0])
            const a0 = number(d?.data?.asks?.[0]?.[0])
            if (b0 > 0 && a0 >= b0) {
              bid = b0
              ask = a0
              price = (b0 + a0) / 2
              spreadPct = ((a0 - b0) / price) * 100
            }
          }
          const fx = price > 0 && priceUsd > 0 ? price / priceUsd : number(impliedRate)
          if (price === null && priceUsd > 0 && fx > 1000) {
            price = Math.round(priceUsd * fx)
            bid = Math.round(price * 0.9996)
            ask = Math.round(price * 1.0004)
            spreadPct = 0.08
            estimated = true
          }
          if (!(price > 0)) throw new Error('Tokocrypto quote unavailable')
          const high = highUsd > 0 && fx > 0 ? Math.round(highUsd * fx) : null
          const low = lowUsd > 0 && fx > 0 ? Math.round(lowUsd * fx) : null
          if (alive) {
            setMarket({
              symbol,
              quote: { symbol, price, bid, ask, spreadPct, change, high, low, estimated, receivedAt: Date.now() },
              error: null,
            })
          }
        } else {
          const response = await fetch(`https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(symbol)}`, { signal })
          if (!response.ok) throw new Error('Market feed unavailable')
          const raw = await response.json()
          const price = Number(raw.lastPrice)
          if (!Number.isFinite(price) || !(price > 0) || raw.symbol !== symbol) throw new Error('Invalid market quote')
          if (alive) setMarket({ symbol, quote: { symbol, price, change: Number(raw.priceChangePercent), high: Number(raw.highPrice), low: Number(raw.lowPrice), receivedAt: Date.now() }, error: null })
        }
      } catch (error) {
        if (alive) setMarket(previous => ({ symbol, quote: previous.symbol === symbol ? previous.quote : null, error: error.message }))
      } finally {
        busy = false
      }
    }
    void refresh()
    const interval = setInterval(refresh, 10000)
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onVisible)
    return () => { alive = false; controller.abort(); clearInterval(interval); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('online', onVisible) }
  }, [symbol, impliedRate])
  return market.symbol === symbol ? market : { quote: null, error: null }
}

export function useClock() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer) }, [])
  return now
}
