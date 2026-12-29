import { useEffect, useRef } from 'react'
import { ChevronDown, Code2, X } from 'lucide-react'
import { amount, apiCost, baseAsset, candleStatus, dateTime, decimalText, hasExit, modelInputs, money, number, reasonLabels, runTime, unitPrice } from '../lib/portfolio'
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

export default function RunDetails({ run, onClose }) {
  const ref = useRef(null)
  const asset = baseAsset(run.symbol)
  const inputs = modelInputs(run)
  useEffect(() => { if (!ref.current.open) ref.current.showModal() }, [])
  return <dialog ref={ref} className="run-dialog" aria-label="Decision details" onClose={onClose} onClick={event => { if (event.target === event.currentTarget) ref.current.close() }}><div className="dialog-content"><div className="dialog-heading"><div><span className="eyebrow">{asset} / USDT · DECISION RECORD</span><h2>{dateTime(runTime(run))} <span>UTC</span></h2></div><button className="icon-button" aria-label="Close decision details" onClick={() => ref.current.close()}><X size={20} /></button></div>
    <div className="detail-status"><Badge action={run.action} /><span>{run.model_id || 'Model unavailable'}</span></div>
    <Ranking run={run} />
    <Rotation run={run} />
    {(run.skip_reason || run.error_code) && <div className="notice">{reasonLabels[run.skip_reason || run.error_code] || run.skip_reason || run.error_code}</div>}
    <dl className="detail-grid">{[
      ['Inputs captured', run.indicators?.snapshot_at ? `${dateTime(run.indicators.snapshot_at)} UTC` : 'Not recorded'],
      ['Candle starts', run.indicators?.candle_open_at ? `${dateTime(run.indicators.candle_open_at)} UTC` : 'Not recorded'],
      ['Scheduled candle end', `${dateTime(run.candle_close_at)} UTC`], ['Candle status at snapshot', candleStatus(run)],
      ['Record saved', run.recorded_at ? `${dateTime(run.recorded_at)} UTC` : 'Not recorded'],
      ['Buy probability', number(run.buy_probability) === null ? '—' : `${amount(number(run.buy_probability) * 100, 2)}%`], ['Sell probability', number(run.sell_probability) === null ? '—' : `${amount(number(run.sell_probability) * 100, 2)}%`],
      [`${asset} quantity`, decimalText(run.quantity_asset)], ['Fill price', unitPrice(run.fill_price)], ['Trade value', money(run.notional_usdt)], [`${asset} trade fee`, run.fee_asset ? `${decimalText(run.fee_amount)} ${run.fee_asset}` : '—'],
      ['Total run fees · USDT', decimalText(run.fee_equivalent_usdt)], ['OpenRouter cost · USD', apiCost(run.openrouter_cost_usd)],
      ['Cash before decision', money(run.cash_before)], ['Cash after decision', money(run.cash_after)], [`${asset} before`, decimalText(run.asset_before)], [`${asset} after`, decimalText(run.asset_after)], ['Quote observed', run.quote_observed_at ? `${dateTime(run.quote_observed_at)} UTC` : '—'], ['Mark price', unitPrice(run.mark_price)],
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {Object.keys(inputs).length > 0 && <><details className="raw-payload"><summary><Code2 size={15} /> Exact model inputs <ChevronDown size={15} /></summary><pre>{JSON.stringify(inputs, null, 2)}</pre></details>
    <p className="dialog-footnote">{run.indicators?.last_candle_is_closed === false ? 'The latest indicator readings include the forming candle as it was at capture time.' : 'Model inputs use completed candles.'} The trader requests a fresh quote after the model responds.</p></>}
  </div></dialog>
}
