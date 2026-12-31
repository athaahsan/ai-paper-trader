import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  fractionToPercentInput,
  isSettingsDirty,
  percentInputToFraction,
  sessionToSettingsForm,
  validateNewSession,
  validateSessionSettings,
} from '../src/lib/adminSettings.js'

const sampleSession = {
  id: 's1',
  name: 'Gemini paper trading',
  timeframe: '5m',
  initial_cash_usdt: 1000,
  probability_threshold: 0.67,
  min_trade_fraction: 0.2,
  max_trade_fraction: 0.5,
  take_profit_percent: 0.02,
  trailing_stop_percent: 0.01,
  stop_loss_percent: 0.02,
  fee_rate: 0.001,
  buy_fee_rate: 0.001,
  sell_fee_rate: 0.001,
}

describe('adminSettings conversions', () => {
  it('converts DB fractions to clean percent inputs without float drift', () => {
    assert.equal(fractionToPercentInput(0.73), '73')
    assert.equal(fractionToPercentInput(0.001), '0.1')
    assert.equal(fractionToPercentInput(0.02), '2')
    assert.equal(percentInputToFraction('73'), 0.73)
    assert.equal(percentInputToFraction('0.1'), 0.001)
    assert.equal(percentInputToFraction(''), null)
  })

  it('builds a clean form from a session and detects dirty edits', () => {
    const form = sessionToSettingsForm(sampleSession)
    assert.deepEqual(form, {
      probabilityThresholdPct: '67',
      minTradePct: '20',
      maxTradePct: '50',
      takeProfitPct: '2',
      trailingStopPct: '1',
      stopLossPct: '2',
      buyFeePct: '0.1',
      sellFeePct: '0.1',
    })
    assert.equal(isSettingsDirty(form, sampleSession), false)
    assert.equal(isSettingsDirty({ ...form, probabilityThresholdPct: '73' }, sampleSession), true)
  })
})

describe('adminSettings validation', () => {
  it('accepts valid sniper settings and maps to DB payload', () => {
    const result = validateSessionSettings({
      probabilityThresholdPct: '73',
      minTradePct: '50',
      maxTradePct: '75',
      takeProfitPct: '2.5',
      trailingStopPct: '1',
      stopLossPct: '2',
      buyFeePct: '0.1',
      sellFeePct: '0.1',
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.payload, {
      probability_threshold: 0.73,
      min_trade_fraction: 0.5,
      max_trade_fraction: 0.75,
      take_profit_percent: 0.025,
      trailing_stop_percent: 0.01,
      stop_loss_percent: 0.02,
      fee_rate: 0.001,
      buy_fee_rate: 0.001,
      sell_fee_rate: 0.001,
    })
  })

  it('rejects out-of-range values matching Postgres constraints', () => {
    const bad = validateSessionSettings({
      probabilityThresholdPct: '45',
      minTradePct: '60',
      maxTradePct: '40',
      takeProfitPct: '0',
      trailingStopPct: '-1',
      stopLossPct: '150',
      buyFeePct: '-0.1',
      sellFeePct: '10',
    })
    assert.equal(bad.ok, false)
    assert.ok(bad.errors.probabilityThresholdPct)
    assert.ok(bad.errors.maxTradePct)
    assert.ok(bad.errors.takeProfitPct)
    assert.ok(bad.errors.trailingStopPct)
    assert.ok(bad.errors.stopLossPct)
    assert.ok(bad.errors.buyFeePct)
    assert.ok(bad.errors.sellFeePct)
  })

  it('validates fresh session payload and locks timeframe to active session', () => {
    const form = sessionToSettingsForm(sampleSession)
    const ok = validateNewSession({ name: ' Sniper v2 ', initialCashUsdt: '1000' }, form, sampleSession)
    assert.equal(ok.ok, true)
    assert.equal(ok.payload.name, 'Sniper v2')
    assert.equal(ok.payload.timeframe, '5m')
    assert.equal(ok.payload.initial_cash_usdt, 1000)
    assert.equal(ok.payload.minimum_trade_usdt, 5)

    const lowCash = validateNewSession({ name: 'Tiny', initialCashUsdt: '3' }, form, sampleSession)
    assert.equal(lowCash.ok, false)
    assert.ok(lowCash.errors.initialCashUsdt)
  })
})
