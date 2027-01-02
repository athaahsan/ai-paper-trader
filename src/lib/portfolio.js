export function number(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function quoteCurrency(session, symbol) {
  if (symbol?.endsWith('_IDR')) return 'IDR'
  if (session?.quote_currency === 'IDR') return 'IDR'
  return 'USDT'
}

export function isIdrSession(session, symbol) {
  return quoteCurrency(session, symbol) === 'IDR'
}

export function exchangeLabel(session, symbol) {
  return isIdrSession(session, symbol) ? 'Tokocrypto Spot' : 'Binance Spot'
}

export function pairLabel(symbol, session) {
  const asset = baseAsset(symbol)
  if (!asset) return symbol || '—'
  return `${asset} / ${quoteCurrency(session, symbol)}`
}

export function chartSymbolFor(symbol) {
  if (!symbol) return ''
  if (symbol.endsWith('_IDR')) return `${baseAsset(symbol)}USDT`
  return symbol
}

export function money(value, decimals = 2, currency = 'USDT') {
  const parsed = number(value)
  if (parsed === null) return '—'
  if (currency === 'IDR') {
    const abs = Math.abs(parsed)
    const maxDigits = decimals === 0 ? 0 : abs > 0 && abs < 100 ? Math.min(2, decimals) : 0
    const formatted = new Intl.NumberFormat('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: maxDigits,
    }).format(abs)
    return `${parsed < 0 ? '-' : ''}Rp ${formatted}`
  }
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: decimals, maximumFractionDigits: decimals,
  }).format(parsed)
}

export function apiCost(value) {
  const parsed = number(value)
  if (parsed === null) return '—'
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 12,
  }).format(parsed)
}

export function costTotals(runs) {
  let tradingFees = 0, openrouterCost = 0, reportedCosts = 0
  for (const run of runs) {
    tradingFees += number(run.fee_equivalent_usdt) ?? 0
    const cost = number(run.openrouter_cost_usd)
    if (cost !== null) { openrouterCost += cost; reportedCosts++ }
  }
  return {
    tradingFees,
    openrouterCost: runs.length && !reportedCosts ? null : openrouterCost,
    missingOpenrouterCosts: runs.length - reportedCosts,
  }
}

export function amount(value, decimals = 8) {
  const parsed = number(value)
  return parsed === null ? '—' : new Intl.NumberFormat('en-US', {
    maximumFractionDigits: decimals, minimumFractionDigits: decimals,
  }).format(parsed)
}

export function percent(value, decimals = 2) {
  const parsed = number(value)
  return parsed === null ? '—' : `${parsed > 0 ? '+' : ''}${parsed.toFixed(decimals)}%`
}

export function dateTime(value, short = false) {
  if (value === null || value === undefined || !Number.isFinite(new Date(value).getTime())) return '—'
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC', ...(short ? {} : { day: '2-digit', month: 'short' }),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(value))
}

export function age(value, now) {
  if (!value) return 'Not yet'
  const seconds = Math.max(0, Math.floor((now - new Date(value).getTime()) / 1000))
  if (seconds < 10) return 'Just now'
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

function firstTimestamp(...values) {
  return values.find(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
}

// Candle end identifies an interval; snapshots may be captured before that end.
export function runTime(run) {
  return firstTimestamp(run?.quote_observed_at, run?.recorded_at, run?.indicators?.snapshot_at,
    run?.indicators?.last_candle_is_closed === false ? null : run?.candle_close_at)
}

export function inputTime(run) {
  return firstTimestamp(run?.indicators?.snapshot_at,
    run?.indicators?.last_candle_is_closed === false ? null : run?.candle_close_at, runTime(run))
}

export function candleStatus(run) {
  return run?.indicators?.last_candle_is_closed === false ? 'Forming at snapshot' : 'Completed candles'
}

export function topGainersList(run) {
  const leaders = run?.indicators?.top_gainers || run?.indicators?.top_gainers_24h
  return Array.isArray(leaders) && leaders.length ? leaders : null
}

export function rankingWindow(run) {
  const raw = run?.indicators?.top_gainers_window || (run?.indicators?.top_gainers_24h ? '24h' : null)
  return raw === '1d' ? '24h' : raw
}

export function rankingVolumePool(run) {
  const value = number(run?.indicators?.top_gainers_volume_pool)
  return value !== null && value > 0 ? value : null
}

export function compactVolume(value) {
  const parsed = number(value)
  if (parsed === null || parsed <= 0) return null
  if (parsed >= 1e9) return `$${(parsed / 1e9).toFixed(parsed >= 1e10 ? 0 : 1)}B`
  if (parsed >= 1e6) return `$${(parsed / 1e6).toFixed(parsed >= 1e8 ? 0 : 1)}M`
  if (parsed >= 1e3) return `$${(parsed / 1e3).toFixed(0)}K`
  return `$${parsed.toFixed(0)}`
}

export function switchLeadThreshold(run) {
  const value = number(run?.indicators?.switch_lead_threshold)
  return value !== null && value >= 0 ? value : null
}

export function relativeLead(run) {
  return number(run?.indicators?.leader_relative_lead)
}

export function isSwingStrategy(run, session) {
  return Boolean(run?.indicators?.strategy === 'tokocrypto_btc_swing' || isIdrSession(session, run?.symbol))
}

export function isGateBlockedRun(run) {
  return Boolean(run && run.indicators?.gate_12h_blocked === true)
}

export function swingGateInfo(run) {
  const meta = run?.indicators
  if (!meta || (meta.strategy !== 'tokocrypto_btc_swing' && meta.buy_probability_12h == null)) return null
  return {
    timeframe: meta.gate_12h_timeframe || '12h',
    buy12h: number(meta.buy_probability_12h),
    min: number(meta.gate_12h_min) ?? 0.70,
    max: number(meta.gate_12h_max) ?? 0.80,
    blocked: Boolean(meta.gate_12h_blocked),
    cached: Boolean(meta.gate_12h_cached),
    closeAt: typeof meta.gate_12h_close_at === 'string' ? meta.gate_12h_close_at : null,
    requiredEntry: number(meta.required_entry_threshold),
    atr4hPercent: number(meta.atr_4h_percent),
    atrTpArmPercent: number(meta.atr_tp_arm_percent),
    atrTrailPercent: number(meta.atr_trail_percent),
    atrSlPercent: number(meta.atr_sl_percent),
    indicators12h: meta.mtf_indicators_12h && typeof meta.mtf_indicators_12h === 'object' ? meta.mtf_indicators_12h : null,
  }
}

export function mtfInfo(run) {
  const meta = run?.indicators
  if (!meta || typeof meta.mtf_timeframe !== 'string') return null
  const primaryTf = typeof meta.mtf_primary_timeframe === 'string' ? meta.mtf_primary_timeframe : '5m'
  const buyPrimary = primaryTf === '1h' ? number(meta.buy_probability_1h) : number(meta.buy_probability_5m)
  const buyConfirm = number(meta.buy_probability_15m)
  return {
    primaryTimeframe: primaryTf,
    timeframe: meta.mtf_timeframe,
    checked: Boolean(meta.mtf_checked),
    buyPrimary,
    buyConfirm,
    buy5m: number(meta.buy_probability_5m),
    buy1h: number(meta.buy_probability_1h),
    buy15m: buyConfirm,
    indicators15m: meta.mtf_indicators && typeof meta.mtf_indicators === 'object' ? meta.mtf_indicators : null,
    skipReason: typeof meta.mtf_skip_reason === 'string' ? meta.mtf_skip_reason : null,
  }
}

export function isHoldingRun(run) {
  if (!run || isGateBlockedRun(run)) return false
  if (run.indicators?.position_mode === 'holding') return true
  if (run.indicators?.position_mode === 'flat') return false
  return run.action !== 'ERROR' && run.buy_probability == null && run.sell_probability == null
}

export function exitTrigger(run) {
  const value = run?.exit_trigger ?? run?.indicators?.exit_trigger
  return value === 'take_profit' || value === 'stop_loss' ? value : null
}

export function positionInfo(run, session) {
  const meta = run?.indicators || {}
  const exitBasis = meta.exit_basis === 'raw_price' ? 'raw_price' : 'net_pnl'
  const tp = number(meta.atr_tp_arm_percent) ?? number(meta.take_profit_percent) ?? number(session?.take_profit_percent)
  const sl = number(meta.atr_sl_percent) ?? number(meta.stop_loss_percent) ?? number(session?.stop_loss_percent)
  const trail = number(meta.atr_trail_percent) ?? number(meta.trailing_stop_percent) ?? number(session?.trailing_stop_percent) ?? 0
  const peakUsdt = number(meta.peak_net_pnl_usdt)
  const peakPct = number(meta.peak_net_pnl_percent)
  const rawPct = number(meta.raw_pnl_percent)
  const peakRawPct = number(meta.peak_raw_percent)
  const floorRawPct = number(meta.trailing_floor_raw_percent)
  const floorPct = number(meta.trailing_floor_percent)
  const activePeak = exitBasis === 'raw_price' ? peakRawPct : peakPct
  const armed = typeof meta.trailing_armed === 'boolean'
    ? meta.trailing_armed
    : Boolean(trail > 0 && tp !== null && activePeak !== null && activePeak >= tp * 100)
  return {
    mode: meta.position_mode || (isHoldingRun(run) ? 'holding' : null),
    exitBasis,
    atr4hPercent: number(meta.atr_4h_percent),
    entryUsdt: number(meta.entry_usdt),
    entryPrice: number(meta.entry_price),
    entryBinancePriceUsdt: number(meta.entry_binance_price_usdt),
    entryAt: typeof meta.entry_at === 'string' ? meta.entry_at : null,
    rawPnlPercent: rawPct,
    peakRawPercent: peakRawPct,
    trailingFloorRawPercent: floorRawPct ?? (exitBasis === 'raw_price' && armed && peakRawPct !== null ? peakRawPct - trail * 100 : null),
    netPnlUsdt: number(meta.net_pnl_usdt),
    netPnlPercent: number(run?.net_pnl_percent ?? meta.net_pnl_percent),
    takeProfitPercent: tp,
    trailingStopPercent: trail,
    stopLossPercent: sl,
    peakNetPnlUsdt: peakUsdt,
    peakNetPnlPercent: peakPct,
    trailingArmed: armed,
    trailingFloorPercent: floorPct ?? (armed && activePeak !== null ? activePeak - trail * 100 : null),
    exitTrigger: exitTrigger(run),
  }
}

export function livePositionPnl(run, session, quote) {
  const info = positionInfo(run, session)
  const asset = number(run?.asset_after)
  if (!asset || asset <= 0 || !info.entryUsdt || info.entryUsdt <= 0) return info
  const price = run?.symbol && quote?.symbol === run.symbol ? number(quote.bid ?? quote.price) : null
  if (!price || price <= 0) return info
  const sellFee = number(session?.sell_fee_rate) ?? 0.001
  const netExit = asset * price * (1 - sellFee)
  const netPnlUsdt = netExit - info.entryUsdt
  const netPnlPercent = (netPnlUsdt / info.entryUsdt) * 100
  const peakNetPnlUsdt = info.peakNetPnlUsdt !== null && info.peakNetPnlUsdt > netPnlUsdt
    ? info.peakNetPnlUsdt : netPnlUsdt
  const peakNetPnlPercent = (peakNetPnlUsdt / info.entryUsdt) * 100
  const rawPnlPercent = info.entryPrice > 0 ? ((price - info.entryPrice) / info.entryPrice) * 100 : info.rawPnlPercent
  const peakRawPercent = rawPnlPercent !== null
    ? (info.peakRawPercent !== null && info.peakRawPercent > rawPnlPercent ? info.peakRawPercent : rawPnlPercent)
    : info.peakRawPercent
  const trail = info.trailingStopPercent ?? 0
  const tp = info.takeProfitPercent ?? 0.02
  if (info.exitBasis === 'raw_price') {
    const trailingArmed = trail > 0 && (info.trailingArmed || (peakRawPercent !== null && peakRawPercent >= tp * 100))
    const trailingFloorRawPercent = trailingArmed && peakRawPercent !== null ? peakRawPercent - trail * 100 : null
    return {
      ...info,
      rawPnlPercent,
      peakRawPercent,
      trailingFloorRawPercent,
      netPnlUsdt,
      netPnlPercent,
      peakNetPnlUsdt,
      peakNetPnlPercent,
      trailingArmed,
      trailingFloorPercent: trailingFloorRawPercent,
      live: true,
    }
  }
  const trailingArmed = trail > 0 && (info.trailingArmed || peakNetPnlPercent >= tp * 100)
  const trailingFloorPercent = trailingArmed ? peakNetPnlPercent - trail * 100 : null
  return {
    ...info,
    rawPnlPercent,
    peakRawPercent,
    netPnlUsdt,
    netPnlPercent,
    peakNetPnlUsdt,
    peakNetPnlPercent,
    trailingArmed,
    trailingFloorPercent,
    live: true,
  }
}

export function feeRates(session) {
  const buy = number(session?.buy_fee_rate)
  const sell = number(session?.sell_fee_rate)
  return { buy, sell }
}

export function feeSummary(session) {
  const { buy, sell } = feeRates(session)
  if (buy === null && sell === null) return '—'
  const fmt = rate => `${amount((rate ?? 0) * 100, 4).replace(/\.?0+$/, '')}%`
  return `Buy ${fmt(buy)} · Sell ${fmt(sell)}`
}

// These saved metadata fields are not sent to the model by the GAS.
export function modelInputs(run) {
  return Object.fromEntries(Object.entries(run?.indicators || {}).filter(([key]) =>
    ![
      'strategy', 'exit_basis',
      'snapshot_at', 'candle_open_at', 'last_candle_is_closed',
      'binance_price_usdt', 'implied_usdt_idr', 'entry_binance_price_usdt',
      'top_gainers', 'top_gainers_window', 'top_gainers_24h', 'top_gainers_volume_pool',
      'switch_lead_threshold', 'leader_relative_lead',
      'active_pair_rank', 'active_pair_change_percent', 'active_pair_market_cap_rank',
      'position_mode', 'entry_usdt', 'entry_price', 'entry_at',
      'take_profit_percent', 'trailing_stop_percent', 'stop_loss_percent',
      'atr_4h_percent', 'atr_tp_arm_percent', 'atr_trail_percent', 'atr_sl_percent',
      'atr_floor_tp_percent', 'atr_floor_trail_percent', 'atr_floor_sl_percent',
      'raw_pnl_percent', 'peak_raw_percent', 'trailing_floor_raw_percent',
      'net_pnl_usdt', 'net_pnl_percent', 'peak_net_pnl_usdt', 'peak_net_pnl_percent',
      'trailing_armed', 'trailing_floor_percent', 'exit_trigger',
      'gate_12h_timeframe', 'gate_12h_min', 'gate_12h_max', 'gate_12h_close_at',
      'gate_12h_cached', 'gate_12h_blocked', 'buy_probability_12h', 'required_entry_threshold',
      'mtf_primary_timeframe', 'mtf_timeframe', 'mtf_checked', 'mtf_weight_primary', 'mtf_weight_confirm',
      'buy_probability_5m', 'buy_probability_1h', 'buy_probability_15m',
      'mtf_indicators', 'mtf_indicators_12h', 'mtf_skip_reason',
    ].includes(key)))
}

export function isRunStale(run, session, now) {
  if (!run) return false
  const timeframe = session?.timeframe || run.indicators?.timeframe
  const match = /^([1-9]\d*)([mhd])$/.exec(timeframe || '')
  const observedAt = Date.parse(runTime(run))
  if (!match || !Number.isFinite(observedAt)) return true
  const unit = { m: 60000, h: 3600000, d: 86400000 }[match[2]]
  return now - observedAt > Number(match[1]) * unit * 2
}

export const reasonLabels = {
  no_cash: 'No cash available', no_asset: 'No holdings in this asset',
  below_minimum_quantity: 'Below the minimum asset quantity',
  below_minimum_trade: 'Below the minimum trade value',
  below_exchange_minimum_notional: 'Below the exchange minimum trade value',
  above_exchange_maximum_quantity: 'Above the exchange quantity limit',
  above_exchange_maximum_notional: 'Above the exchange trade value limit',
  indicator_failed: 'Indicator calculation failed', model_failed: 'Model request failed',
  invalid_model_response: 'Invalid model response', market_data_failed: 'Market quote unavailable',
}

export function baseAsset(symbol) {
  if (typeof symbol !== 'string') return ''
  if (symbol.endsWith('_IDR')) return symbol.slice(0, -4)
  if (symbol.endsWith('USDT')) return symbol.slice(0, -4)
  return ''
}

export function coinIconUrls(asset) {
  const clean = typeof asset === 'string' ? asset.trim().toUpperCase() : ''
  if (!/^[\p{L}\p{N}]+$/u.test(clean)) return []
  const stripped = clean.replace(/^\d+/, '')
  const tickers = stripped && stripped !== clean ? [clean, stripped] : [clean]
  return tickers.flatMap(ticker => [
    `https://bin.bnbstatic.com/static/assets/logos/${encodeURIComponent(ticker)}.png`,
    `https://assets.coincap.io/assets/icons/${encodeURIComponent(ticker.toLowerCase())}@2x.png`,
  ])
}

export function modelName(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^~/, '').replace(/-\d{8}$/, '')
}

// Keep the significant digits in small prices, quantities and MACD readings.
export function decimalText(value, minimum = 0) {
  const parsed = number(value)
  if (parsed === null) return '—'
  if (parsed !== 0 && Math.abs(parsed) < 1e-16) return String(parsed)
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: minimum, maximumFractionDigits: 20,
  }).format(parsed)
}

export function unitPrice(value, currency = 'USDT') {
  const parsed = number(value)
  if (parsed === null) return '—'
  if (currency === 'IDR') return money(parsed, 0, 'IDR')
  return '$' + decimalText(parsed, 2)
}

export function hasExit(run) {
  return number(run.rotation?.quantity) > 0
}

export function tradeCount(runs) {
  return runs.reduce((count, run) =>
    count + Number(hasExit(run)) + Number(run.action === 'BUY' || run.action === 'SELL'), 0)
}

export function marketQuote(symbol, market, lastMark, now) {
  const ticker = symbol && market.quote?.symbol === symbol ? market.quote : null
  const fresh = Boolean(ticker && !market.error && now - ticker.receivedAt < 30000)
  const recorded = symbol && lastMark?.symbol === symbol && number(lastMark.mark_price) > 0
    ? { symbol, price: number(lastMark.mark_price), receivedAt: Date.parse(runTime(lastMark)) }
    : null
  const quote = !ticker || (!fresh && recorded?.receivedAt > ticker.receivedAt) ? recorded : ticker
  return { quote, fresh }
}

export function portfolio(session, latest, quote) {
  const baseline = number(session?.initial_cash_usdt)
  const cash = latest ? number(latest.cash_after) : baseline
  const asset = latest ? number(latest.asset_after) : session ? 0 : null
  const price = latest?.symbol && latest.symbol === quote?.symbol ? number(quote.price) : null
  const assetValue = asset === 0 ? 0 : asset !== null && price > 0 ? asset * price : null
  const equity = cash !== null && assetValue !== null ? cash + assetValue : null
  const pnl = equity !== null && baseline !== null ? equity - baseline : null
  return { cash, asset, assetValue, equity, pnl,
    returnPercent: pnl !== null && baseline > 0 ? pnl / baseline * 100 : null,
    allocation: equity > 0 ? assetValue / equity * 100 : equity === 0 ? 0 : null,
  }
}

export function equityPoints(runs) {
  return [...runs].reverse().flatMap(run => {
    const cash = number(run.cash_after), asset = number(run.asset_after), price = number(run.mark_price)
    const time = Date.parse(runTime(run))
    if (cash === null || asset === null || (asset !== 0 && price === null) || !Number.isFinite(time)) return []
    return [{ time, value: cash + asset * (price ?? 0), symbol: run.symbol, rotated: Boolean(run.rotation) }]
  }).sort((a, b) => a.time - b.time)
}

export function durationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const minutes = Math.round(ms / 60000)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rem = minutes % 60
  if (hours < 24) return rem ? `${hours}h ${rem}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours ? `${days}d ${remHours}h` : `${days}d`
}

export function pairedTrades(runs) {
  const ordered = [...runs].sort((a, b) => {
    const ta = Date.parse(runTime(a)), tb = Date.parse(runTime(b))
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb
    return Date.parse(a.candle_close_at) - Date.parse(b.candle_close_at)
  })
  const trades = []
  let open = null
  for (const run of ordered) {
    if (run.action === 'BUY') {
      open = {
        id: run.id || run.candle_close_at,
        symbol: run.symbol,
        openedAt: runTime(run),
        buyProbability: number(run.buy_probability),
        entryPrice: number(run.fill_price),
        entryUsdt: number(run.notional_usdt),
        buyRun: run,
      }
    } else if (run.action === 'SELL') {
      const closedAt = runTime(run)
      const matched = open && open.symbol === run.symbol ? open : null
      const meta = run.indicators || {}
      const openedAt = matched?.openedAt || (typeof meta.entry_at === 'string' ? meta.entry_at : null)
      const entryPrice = matched?.entryPrice ?? number(meta.entry_price)
      const entryUsdt = matched?.entryUsdt ?? number(meta.entry_usdt)
      const exitPrice = number(run.fill_price)
      const exitUsdt = number(run.notional_usdt)
      const sellFee = number(run.fee_amount) ?? 0
      const netPnlUsdt = number(meta.net_pnl_usdt) ??
        (exitUsdt !== null && entryUsdt !== null ? exitUsdt - sellFee - entryUsdt : null)
      const netPnlPercent = number(run.net_pnl_percent ?? meta.net_pnl_percent) ??
        (netPnlUsdt !== null && entryUsdt > 0 ? (netPnlUsdt / entryUsdt) * 100 : null)
      const openedMs = Date.parse(openedAt), closedMs = Date.parse(closedAt)
      trades.push({
        id: run.id || run.candle_close_at,
        symbol: run.symbol,
        status: 'closed',
        openedAt,
        closedAt,
        durationMs: Number.isFinite(openedMs) && Number.isFinite(closedMs) ? Math.max(0, closedMs - openedMs) : null,
        buyProbability: matched?.buyProbability ?? null,
        entryPrice,
        exitPrice,
        entryUsdt,
        exitUsdt,
        exitTrigger: exitTrigger(run),
        netPnlUsdt,
        netPnlPercent,
        buyRun: matched?.buyRun || null,
        sellRun: run,
      })
      if (matched) open = null
    }
  }
  if (open) {
    trades.push({
      ...open,
      status: 'open',
      closedAt: null,
      durationMs: null,
      exitPrice: null,
      exitUsdt: null,
      exitTrigger: null,
      netPnlUsdt: null,
      netPnlPercent: null,
      sellRun: null,
    })
  }
  return trades.reverse()
}
