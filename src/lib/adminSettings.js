function cleanDecimal(value) {
  if (!Number.isFinite(value)) return ''
  return String(Number(value.toPrecision(10)))
}

export function fractionToPercentInput(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return ''
  return cleanDecimal(parsed * 100)
}

export function percentInputToFraction(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  const parsed = Number(text)
  if (!Number.isFinite(parsed)) return null
  return Number((parsed / 100).toPrecision(10))
}

export function sessionToSettingsForm(session) {
  const buyFee = session?.buy_fee_rate ?? session?.fee_rate ?? 0.001
  const sellFee = session?.sell_fee_rate ?? session?.fee_rate ?? 0.001
  return {
    probabilityThresholdPct: fractionToPercentInput(session?.probability_threshold ?? 0.67),
    minTradePct: fractionToPercentInput(session?.min_trade_fraction ?? 0.20),
    maxTradePct: fractionToPercentInput(session?.max_trade_fraction ?? 0.50),
    takeProfitPct: fractionToPercentInput(session?.take_profit_percent ?? 0.02),
    trailingStopPct: fractionToPercentInput(session?.trailing_stop_percent ?? 0),
    stopLossPct: fractionToPercentInput(session?.stop_loss_percent ?? 0.02),
    buyFeePct: fractionToPercentInput(buyFee),
    sellFeePct: fractionToPercentInput(sellFee),
  }
}

export function validateSessionSettings(form) {
  const errors = {}
  const threshold = percentInputToFraction(form.probabilityThresholdPct)
  const minTrade = percentInputToFraction(form.minTradePct)
  const maxTrade = percentInputToFraction(form.maxTradePct)
  const tp = percentInputToFraction(form.takeProfitPct)
  const trail = percentInputToFraction(form.trailingStopPct)
  const sl = percentInputToFraction(form.stopLossPct)
  const buyFee = percentInputToFraction(form.buyFeePct)
  const sellFee = percentInputToFraction(form.sellFeePct)

  if (threshold === null || threshold < 0.50 || threshold >= 1) {
    errors.probabilityThresholdPct = 'Must be between 50% and 99.9%.'
  }
  if (minTrade === null || minTrade <= 0 || minTrade > 1) {
    errors.minTradePct = 'Must be above 0% and at most 100%.'
  }
  if (maxTrade === null || maxTrade <= 0 || maxTrade > 1) {
    errors.maxTradePct = 'Must be above 0% and at most 100%.'
  }
  if (!errors.minTradePct && !errors.maxTradePct && minTrade > maxTrade) {
    errors.maxTradePct = 'Max buy must be greater than or equal to min buy.'
  }
  if (tp === null || tp <= 0 || tp > 1) {
    errors.takeProfitPct = 'Must be above 0% and at most 100%.'
  }
  if (trail === null || trail < 0 || trail >= 1) {
    errors.trailingStopPct = 'Must be between 0% (fixed TP) and 99.9%.'
  }
  if (sl === null || sl <= 0 || sl > 1) {
    errors.stopLossPct = 'Must be above 0% and at most 100%.'
  }
  if (buyFee === null || buyFee < 0 || buyFee >= 0.1) {
    errors.buyFeePct = 'Must be between 0% and 9.99%.'
  }
  if (sellFee === null || sellFee < 0 || sellFee >= 0.1) {
    errors.sellFeePct = 'Must be between 0% and 9.99%.'
  }

  if (Object.keys(errors).length) {
    return { ok: false, errors, payload: null }
  }

  return {
    ok: true,
    errors: {},
    payload: {
      probability_threshold: threshold,
      min_trade_fraction: minTrade,
      max_trade_fraction: maxTrade,
      take_profit_percent: tp,
      trailing_stop_percent: trail,
      stop_loss_percent: sl,
      fee_rate: buyFee,
      buy_fee_rate: buyFee,
      sell_fee_rate: sellFee,
    },
  }
}

export function isSettingsDirty(form, session) {
  if (!session) return false
  const baseline = sessionToSettingsForm(session)
  return Object.keys(baseline).some(key => {
    const a = percentInputToFraction(form[key])
    const b = percentInputToFraction(baseline[key])
    if (a === null || b === null) return String(form[key] ?? '').trim() !== baseline[key]
    return Math.abs(a - b) > 1e-9
  })
}

export function validateNewSession(newForm, settingsForm, activeSession) {
  const settings = validateSessionSettings(settingsForm)
  const errors = { ...settings.errors }
  const name = String(newForm.name ?? '').trim()
  const cashRaw = String(newForm.initialCashUsdt ?? '').trim()
  const initialCash = cashRaw ? Number(cashRaw) : null
  const timeframe = activeSession?.timeframe === '15m' ? '15m' : '5m'

  if (!name) {
    errors.name = 'Session name is required.'
  }
  if (initialCash === null || !Number.isFinite(initialCash) || initialCash < 5 || initialCash > 1e8) {
    errors.initialCashUsdt = 'Starting cash must be at least 5 USDT.'
  }

  if (Object.keys(errors).length || !settings.ok) {
    return { ok: false, errors, payload: null }
  }

  return {
    ok: true,
    errors: {},
    payload: {
      name,
      timeframe,
      initial_cash_usdt: Number(initialCash.toPrecision(10)),
      minimum_trade_usdt: 5,
      ...settings.payload,
    },
  }
}
