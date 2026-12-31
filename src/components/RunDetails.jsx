import { useEffect, useRef } from 'react'
import { ChevronDown, Code2, X } from 'lucide-react'
import { amount, apiCost, baseAsset, candleStatus, dateTime, decimalText, hasExit, isHoldingRun, modelInputs, money, mtfInfo, number, percent, positionInfo, reasonLabels, runTime, unitPrice } from '../lib/portfolio'
import { Ranking } from './Market'
import { Badge } from './Panels'

function Rotation({ run }) {
  const exit = run.rotation
  if (!exit) return null
  const previous = baseAsset(exit.from_symbol)
  return <section className="rotation-detail">
    <h3>{previous} → {baseAsset(run.symbol)}</h3>
    {hasExit(run) ? <>
      <p>Sold the full {previous} position for USDT. The decision below applies to {baseAsset(run.symbol)}.</p>
      <dl className="detail-grid">
        <div><dt>Quantity sold · {previous}</dt><dd>{decimalText(exit.quantity)}</dd></div>
        <div><dt>Exit price</dt><dd>{unitPrice(exit.fill_price)}</dd></div>
        <div><dt>Sale value</dt><dd>{unitPrice(exit.notional_usdt)}</dd></div>
        <div><dt>Exit fee · USDT</dt><dd>{decimalText(exit.fee_usdt)}</dd></div>
        <div><dt>Cash before sale</dt><dd>{money(exit.cash_before)}</dd></div>
        <div><dt>Cash after sale</dt><dd>{money(exit.cash_after)}</dd></div>
        <div><dt>Exit quote</dt><dd>{dateTime(exit.quote_observed_at)} UTC</dd></div>
      </dl>
    </> : <p>No {previous} was held, so the pair changed without a sale.</p>}
  </section>
}

function PositionSummary({ run }) {
  if (!isHoldingRun(run)) return null
  const info = positionInfo(run)
  const triggerLabel = info.exitTrigger === 'take_profit'
    ? 'Take profit (+TP)' : info.exitTrigger === 'stop_loss' ? 'Stop loss (−SL)' : info.trailingArmed ? 'Trailing TP armed' : 'Holding (within targets)'
  const tp = info.takeProfitPercent === null ? '—' : `+${amount(info.takeProfitPercent * 100, 2).replace(/\.?0+$/, '')}%`
  const trail = info.trailingStopPercent > 0 ? ` (${amount(info.trailingStopPercent * 100, 2).replace(/\.?0+$/, '')}% trail)` : ''
  const sl = info.stopLossPercent === null ? '—' : `−${amount(info.stopLossPercent * 100, 2).replace(/\.?0+$/, '')}%`
  return <section className="rotation-detail">
    <h3>Position monitor · {triggerLabel}</h3>
    <p>Deterministic net PnL check against the opening buy cost, including buy and sell fees. Gemini was skipped on this candle.</p>
    <dl className="detail-grid">
      <div><dt>Entry price</dt><dd>{unitPrice(info.entryPrice)}</dd></div>
      <div><dt>Entry cost · USDT</dt><dd>{money(info.entryUsdt)}</dd></div>
      <div><dt>Net PnL · USDT</dt><dd className={info.netPnlUsdt !== null ? (info.netPnlUsdt >= 0 ? 'positive' : 'negative') : ''}>{info.netPnlUsdt === null ? '—' : `${info.netPnlUsdt > 0 ? '+' : ''}${money(info.netPnlUsdt)}`}</dd></div>
      <div><dt>Net PnL · %</dt><dd className={info.netPnlPercent !== null ? (info.netPnlPercent >= 0 ? 'positive' : 'negative') : ''}>{percent(info.netPnlPercent)}</dd></div>
      {info.peakNetPnlPercent !== null && <div><dt>Peak net PnL</dt><dd className={info.peakNetPnlPercent >= 0 ? 'positive' : 'negative'}>{percent(info.peakNetPnlPercent)}</dd></div>}
      {info.trailingArmed && info.trailingFloorPercent !== null && <div><dt>Trailing floor</dt><dd className="positive">{percent(info.trailingFloorPercent)}</dd></div>}
      <div><dt>Exit targets (net)</dt><dd>{tp}{trail} / {sl}</dd></div>
      <div><dt>Opened at</dt><dd>{info.entryAt ? `${dateTime(info.entryAt)} UTC` : '—'}</dd></div>
    </dl>
  </section>
}

export default function RunDetails({ run, onClose }) {
  const ref = useRef(null)
  const asset = baseAsset(run.symbol)
  const inputs = modelInputs(run)
  const holdingRun = isHoldingRun(run)
  const mtf = mtfInfo(run)
  useEffect(() => { if (!ref.current.open) ref.current.showModal() }, [])
  return <dialog ref={ref} className="run-dialog" aria-label="Decision details" onClose={onClose} onClick={event => { if (event.target === event.currentTarget) ref.current.close() }}><div className="dialog-content"><div className="dialog-heading"><div><span className="eyebrow">{asset} / USDT · DECISION RECORD</span><h2>{dateTime(runTime(run))} <span>UTC</span></h2></div><button className="icon-button" aria-label="Close decision details" onClick={() => ref.current.close()}><X size={20} /></button></div>
    <div className="detail-status"><Badge action={run.action} /><span>{holdingRun ? 'Deterministic TP/SL (Gemini skipped)' : run.model_id || 'Model unavailable'}</span></div>
    {!holdingRun && <Ranking run={run} />}
    <PositionSummary run={run} />
    <Rotation run={run} />
    {(run.skip_reason || run.error_code) && <div className="notice">{reasonLabels[run.skip_reason || run.error_code] || run.skip_reason || run.error_code}</div>}
    <dl className="detail-grid">{[
      ['Inputs captured', run.indicators?.snapshot_at ? `${dateTime(run.indicators.snapshot_at)} UTC` : 'Not recorded'],
      ['Candle starts', run.indicators?.candle_open_at ? `${dateTime(run.indicators.candle_open_at)} UTC` : 'Not recorded'],
      ['Scheduled candle end', `${dateTime(run.candle_close_at)} UTC`], ['Candle status at snapshot', candleStatus(run)],
      ['Record saved', run.recorded_at ? `${dateTime(run.recorded_at)} UTC` : 'Not recorded'],
      ['Buy probability', number(run.buy_probability) === null ? '—' : `${amount(number(run.buy_probability) * 100, 2)}%`], ['Sell probability', number(run.sell_probability) === null ? '—' : `${amount(number(run.sell_probability) * 100, 2)}%`],
      ...(mtf ? [
        ['5m Buy score (⅔)', mtf.buy5m === null ? '—' : `${amount(mtf.buy5m * 100, 2)}%`],
        [`${mtf.timeframe} Buy score (⅓)`, mtf.checked && mtf.buy15m !== null ? `${amount(mtf.buy15m * 100, 2)}%` : 'Skipped (5m below floor)'],
      ] : []),
      [`${asset} quantity`, decimalText(run.quantity_asset)], ['Fill price', unitPrice(run.fill_price)], ['Trade value', money(run.notional_usdt)], [`${asset} trade fee`, run.fee_asset ? `${decimalText(run.fee_amount)} ${run.fee_asset}` : '—'],
      ['Total run fees · USDT', decimalText(run.fee_equivalent_usdt)], ['AI cost · USD', apiCost(run.openrouter_cost_usd)],
      ['Cash before decision', money(run.cash_before)], ['Cash after decision', money(run.cash_after)], [`${asset} before`, decimalText(run.asset_before)], [`${asset} after`, decimalText(run.asset_after)], ['Quote observed', run.quote_observed_at ? `${dateTime(run.quote_observed_at)} UTC` : '—'], ['Mark price', unitPrice(run.mark_price)],
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {Object.keys(inputs).length > 0 && <><details className="raw-payload"><summary><Code2 size={15} /> Exact {inputs.timeframe || '5m'} model inputs <ChevronDown size={15} /></summary><pre>{JSON.stringify(inputs, null, 2)}</pre></details>
    {mtf?.indicators15m && <details className="raw-payload"><summary><Code2 size={15} /> Exact {mtf.timeframe} model inputs <ChevronDown size={15} /></summary><pre>{JSON.stringify(mtf.indicators15m, null, 2)}</pre></details>}
    <p className="dialog-footnote">{run.indicators?.last_candle_is_closed === false ? 'The latest indicator readings include the forming candle as it was at capture time.' : 'Model inputs use completed candles.'} The trader requests a fresh quote after the model responds.</p></>}
  </div></dialog>
}
