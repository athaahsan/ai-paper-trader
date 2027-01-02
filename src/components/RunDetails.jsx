import { useEffect, useRef } from 'react'
import { ChevronDown, Code2, X } from 'lucide-react'
import { amount, apiCost, baseAsset, candleStatus, dateTime, decimalText, hasExit, isGateBlockedRun, isHoldingRun, modelInputs, money, mtfInfo, number, pairLabel, percent, positionInfo, quoteCurrency, reasonLabels, runTime, swingGateInfo, unitPrice } from '../lib/portfolio'
import { Ranking } from './Market'
import { Badge } from './Panels'

function Rotation({ run, currency }) {
  const exit = run.rotation
  if (!exit) return null
  const fmtMoney = val => money(val, currency === 'IDR' ? 0 : 2, currency)
  const previous = baseAsset(exit.from_symbol)
  return <section className="rotation-detail">
    <h3>{previous} → {baseAsset(run.symbol)}</h3>
    {hasExit(run) ? <>
      <p>Sold the full {previous} position for {currency}. The decision below applies to {baseAsset(run.symbol)}.</p>
      <dl className="detail-grid">
        <div><dt>Quantity sold · {previous}</dt><dd>{decimalText(exit.quantity)}</dd></div>
        <div><dt>Exit price</dt><dd>{unitPrice(exit.fill_price, currency)}</dd></div>
        <div><dt>Sale value</dt><dd>{fmtMoney(exit.notional_usdt)}</dd></div>
        <div><dt>Exit fee · {currency}</dt><dd>{decimalText(exit.fee_usdt)}</dd></div>
        <div><dt>Cash before sale</dt><dd>{fmtMoney(exit.cash_before)}</dd></div>
        <div><dt>Cash after sale</dt><dd>{fmtMoney(exit.cash_after)}</dd></div>
        <div><dt>Exit quote</dt><dd>{dateTime(exit.quote_observed_at)} UTC</dd></div>
      </dl>
    </> : <p>No {previous} was held, so the pair changed without a sale.</p>}
  </section>
}

function PositionSummary({ run, currency }) {
  if (!isHoldingRun(run)) return null
  const info = positionInfo(run)
  const rawMode = info.exitBasis === 'raw_price'
  const fmtMoney = val => money(val, currency === 'IDR' ? 0 : 2, currency)
  const triggerLabel = info.exitTrigger === 'take_profit'
    ? 'Take profit (+TP)' : info.exitTrigger === 'stop_loss' ? 'Stop loss (−SL)' : info.trailingArmed ? 'Trailing TP armed' : 'Holding (within targets)'
  const tp = info.takeProfitPercent === null ? '—' : `+${amount(info.takeProfitPercent * 100, 2).replace(/\.?0+$/, '')}%`
  const trail = info.trailingStopPercent > 0 ? ` (${amount(info.trailingStopPercent * 100, 2).replace(/\.?0+$/, '')}% trail)` : ''
  const sl = info.stopLossPercent === null ? '—' : `−${amount(info.stopLossPercent * 100, 2).replace(/\.?0+$/, '')}%`
  return <section className="rotation-detail">
    <h3>Position monitor · {triggerLabel}</h3>
    <p>{rawMode
      ? 'Deterministic RAW price check against locked 4h ATR targets (using live Tokocrypto bid VWAP). Net PnL includes buy/sell fees and tax. Gemini was skipped.'
      : 'Deterministic net PnL check against the opening buy cost, including buy and sell fees. Gemini was skipped on this candle.'}</p>
    <dl className="detail-grid">
      <div><dt>Entry price</dt><dd>{unitPrice(info.entryPrice, currency)}</dd></div>
      <div><dt>Entry cost · {currency}</dt><dd>{fmtMoney(info.entryUsdt)}</dd></div>
      {rawMode && info.rawPnlPercent !== null && <div><dt>Raw price move</dt><dd className={info.rawPnlPercent >= 0 ? 'positive' : 'negative'}>{percent(info.rawPnlPercent)}</dd></div>}
      {rawMode && info.peakRawPercent !== null && <div><dt>Peak raw move</dt><dd className={info.peakRawPercent >= 0 ? 'positive' : 'negative'}>{percent(info.peakRawPercent)}</dd></div>}
      <div><dt>Net PnL · {currency}</dt><dd className={info.netPnlUsdt !== null ? (info.netPnlUsdt >= 0 ? 'positive' : 'negative') : ''}>{info.netPnlUsdt === null ? '—' : `${info.netPnlUsdt > 0 ? '+' : ''}${fmtMoney(info.netPnlUsdt)}`}</dd></div>
      <div><dt>Net PnL · %</dt><dd className={info.netPnlPercent !== null ? (info.netPnlPercent >= 0 ? 'positive' : 'negative') : ''}>{percent(info.netPnlPercent)}</dd></div>
      {!rawMode && info.peakNetPnlPercent !== null && <div><dt>Peak net PnL</dt><dd className={info.peakNetPnlPercent >= 0 ? 'positive' : 'negative'}>{percent(info.peakNetPnlPercent)}</dd></div>}
      {info.trailingArmed && (rawMode ? info.trailingFloorRawPercent : info.trailingFloorPercent) !== null && <div><dt>Trailing floor ({rawMode ? 'raw' : 'net'})</dt><dd className="positive">{percent(rawMode ? info.trailingFloorRawPercent : info.trailingFloorPercent)}</dd></div>}
      <div><dt>Exit targets ({rawMode ? 'raw 4h ATR' : 'net'})</dt><dd>{tp}{trail} / {sl}</dd></div>
      {info.atr4hPercent !== null && <div><dt>Entry 4h ATR(14)</dt><dd>{info.atr4hPercent.toFixed(2)}%</dd></div>}
      <div><dt>Opened at</dt><dd>{info.entryAt ? `${dateTime(info.entryAt)} UTC` : '—'}</dd></div>
    </dl>
  </section>
}

export default function RunDetails({ run, session, onClose }) {
  const ref = useRef(null)
  const asset = baseAsset(run.symbol)
  const currency = quoteCurrency(session, run.symbol)
  const isIdr = currency === 'IDR'
  const fmtMoney = val => money(val, isIdr ? 0 : 2, currency)
  const inputs = modelInputs(run)
  const holdingRun = isHoldingRun(run)
  const gateBlocked = isGateBlockedRun(run)
  const gate = swingGateInfo(run)
  const mtf = mtfInfo(run)
  const spread = number(run?.market?.spread_percent)
  const slippage = number(run?.market?.slippage_percent)
  const priceSource = run?.market?.price_source
  useEffect(() => { if (!ref.current.open) ref.current.showModal() }, [])
  return <dialog ref={ref} className="run-dialog" aria-label="Decision details" onClose={onClose} onClick={event => { if (event.target === event.currentTarget) ref.current.close() }}><div className="dialog-content"><div className="dialog-heading"><div><span className="eyebrow">{pairLabel(run.symbol, session)} · DECISION RECORD</span><h2>{dateTime(runTime(run))} <span>UTC</span></h2></div><button className="icon-button" aria-label="Close decision details" onClick={() => ref.current.close()}><X size={20} /></button></div>
    <div className="detail-status"><Badge action={run.action} /><span>{holdingRun ? 'Deterministic TP/SL (Gemini skipped)' : gateBlocked ? '12h macro gate blocked (entry skipped)' : run.model_id || 'Model unavailable'}</span></div>
    {!holdingRun && <Ranking run={run} session={session} />}
    <PositionSummary run={run} currency={currency} />
    <Rotation run={run} currency={currency} />
    {(run.skip_reason || run.error_code) && <div className="notice">{reasonLabels[run.skip_reason || run.error_code] || run.skip_reason || run.error_code}</div>}
    <dl className="detail-grid">{[
      ['Inputs captured', run.indicators?.snapshot_at ? `${dateTime(run.indicators.snapshot_at)} UTC` : 'Not recorded'],
      ['Candle starts', run.indicators?.candle_open_at ? `${dateTime(run.indicators.candle_open_at)} UTC` : 'Not recorded'],
      ['Scheduled candle end', `${dateTime(run.candle_close_at)} UTC`], ['Candle status at snapshot', candleStatus(run)],
      ['Record saved', run.recorded_at ? `${dateTime(run.recorded_at)} UTC` : 'Not recorded'],
      ...(gate ? [
        ['12h Gate Buy', gate.buy12h === null ? '—' : `${amount(gate.buy12h * 100, 2)}%${gate.cached ? ' (cached)' : ''}`],
        ['Dynamic entry bar', gate.blocked ? 'Blocked (< 70%)' : gate.requiredEntry !== null ? `>= ${amount(gate.requiredEntry * 100, 2)}%` : '—'],
      ] : []),
      ['Buy probability', number(run.buy_probability) === null ? '—' : `${amount(number(run.buy_probability) * 100, 2)}%`],
      ['Sell probability', number(run.sell_probability) === null ? '—' : `${amount(number(run.sell_probability) * 100, 2)}%`],
      ...(mtf ? [
        [`${mtf.primaryTimeframe} Buy score (⅔)`, mtf.buyPrimary === null ? '—' : `${amount(mtf.buyPrimary * 100, 2)}%`],
        [`${mtf.timeframe} Buy score (⅓)`, mtf.checked && mtf.buyConfirm !== null ? `${amount(mtf.buyConfirm * 100, 2)}%` : `Skipped (${mtf.primaryTimeframe} below floor)`],
      ] : []),
      ...(gate?.atr4hPercent != null ? [
        ['4h ATR(14)', `${gate.atr4hPercent.toFixed(2)}%`],
        ['Locked RAW exits', `+${amount((gate.atrTpArmPercent ?? 0) * 100, 2)}% / ${amount((gate.atrTrailPercent ?? 0) * 100, 2)}% trail / −${amount((gate.atrSlPercent ?? 0) * 100, 2)}%`],
      ] : []),
      [`${asset} quantity`, decimalText(run.quantity_asset)],
      ['Fill price', unitPrice(run.fill_price, currency)],
      ['Trade value', fmtMoney(run.notional_usdt)],
      [`${asset} trade fee`, run.fee_asset ? `${decimalText(run.fee_amount)} ${run.fee_asset}` : '—'],
      [`Total run fees · ${currency}`, fmtMoney(run.fee_equivalent_usdt)],
      ['AI cost · USD', apiCost(run.openrouter_cost_usd)],
      ...(priceSource ? [['Price feed', priceSource === 'tokocrypto_orderbook' ? 'Tokocrypto live orderbook' : 'Binance × USD/IDR fallback']] : []),
      ...(spread !== null ? [['Orderbook spread', `${spread.toFixed(3)}%${slippage !== null ? ` · Slip ${slippage.toFixed(3)}%` : ''}`]] : []),
      ['Cash before decision', fmtMoney(run.cash_before)],
      ['Cash after decision', fmtMoney(run.cash_after)],
      [`${asset} before`, decimalText(run.asset_before)],
      [`${asset} after`, decimalText(run.asset_after)],
      ['Quote observed', run.quote_observed_at ? `${dateTime(run.quote_observed_at)} UTC` : '—'],
      ['Mark price', unitPrice(run.mark_price, currency)],
    ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {gate?.indicators12h && <details className="raw-payload"><summary><Code2 size={15} /> Exact 12h gate model inputs <ChevronDown size={15} /></summary><pre>{JSON.stringify(gate.indicators12h, null, 2)}</pre></details>}
    {Object.keys(inputs).length > 0 && <><details className="raw-payload"><summary><Code2 size={15} /> Exact {inputs.timeframe || '1h'} model inputs <ChevronDown size={15} /></summary><pre>{JSON.stringify(inputs, null, 2)}</pre></details>
    {mtf?.indicators15m && <details className="raw-payload"><summary><Code2 size={15} /> Exact {mtf.timeframe} model inputs <ChevronDown size={15} /></summary><pre>{JSON.stringify(mtf.indicators15m, null, 2)}</pre></details>}
    <p className="dialog-footnote">{run.indicators?.last_candle_is_closed === false ? 'The latest entry indicator readings include the forming candle as it was at capture time.' : 'Model inputs use completed candles.'} The trader requests a fresh orderbook quote after the model responds.</p></>}
  </div></dialog>
}
