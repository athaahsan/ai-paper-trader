import { useRef, useState } from 'react'
import { Activity, ArrowDownLeft, ArrowRight, ArrowUpRight, CandlestickChart, Clock3, Download, Layers3, ShieldCheck, Zap } from 'lucide-react'
import { Hint } from './Controls'
import { CoinIcon } from './Market'
import { age, amount, baseAsset, dateTime, decimalText, durationText, exitTrigger, hasExit, isGateBlockedRun, isHoldingRun, isRunStale, livePositionPnl, money, mtfInfo, number, pairedTrades, percent, positionInfo, quoteCurrency, rankingWindow, reasonLabels, relativeLead, runTime, swingGateInfo, switchLeadThreshold, topGainersList, unitPrice } from '../lib/portfolio'

export function Badge({ action }) { return <span className={`badge ${String(action || 'waiting').toLowerCase()}`}>{action || 'WAITING'}</span> }
export function Empty({ title, children, icon: Icon = Activity }) { return <div className="empty"><Icon size={30} strokeWidth={1.2} /><h3>{title}</h3><p>{children}</p></div> }
export function Stat({ label, value, detail, icon: Icon, tone = '', suffix }) {
  return <div className="stat"><div className="stat-label">{label}<Icon size={16} /></div><div className={`stat-value ${tone}`}>{value}{suffix && <span>{suffix}</span>}</div><div className="stat-detail">{detail}</div></div>
}

export function Decision({ run, session, quote, now, onDetails }) {
  const old = isRunStale(run, session, now)
  const asset = baseAsset(run?.symbol)
  const currency = quoteCurrency(session, run?.symbol)
  const isIdr = currency === 'IDR'
  const fmtMoney = val => money(val, isIdr ? 0 : 2, currency)

  // Mode 1: Open / Exited Position Monitor
  if (isHoldingRun(run)) {
    const info = run.action === 'HOLD' ? livePositionPnl(run, session, quote) : positionInfo(run, session)
    const rawMode = info.exitBasis === 'raw_price'
    const tpPct = (info.takeProfitPercent ?? (isIdr ? 0.03 : 0.02)) * 100
    const trailPct = (info.trailingStopPercent ?? 0) * 100
    const slPct = (info.stopLossPercent ?? (isIdr ? 0.025 : 0.02)) * 100
    const tpLabel = amount(tpPct, 2).replace(/\.?0+$/, '')
    const trailLabel = amount(trailPct, 2).replace(/\.?0+$/, '')
    const slLabel = amount(slPct, 2).replace(/\.?0+$/, '')
    const barMetric = rawMode ? info.rawPnlPercent : info.netPnlPercent
    const barPeak = rawMode ? info.peakRawPercent : info.peakNetPnlPercent
    const barFloor = rawMode ? info.trailingFloorRawPercent : info.trailingFloorPercent
    const netPnl = info.netPnlPercent
    const topPct = Math.max(tpPct, barPeak ?? 0, barMetric ?? 0)
    const span = topPct + slPct
    const zeroPos = span > 0 ? (slPct / span) * 100 : 50
    const clamped = barMetric === null || span <= 0 ? zeroPos : Math.max(0, Math.min(100, ((barMetric + slPct) / span) * 100))
    const fillLeft = Math.min(zeroPos, clamped)
    const fillWidth = Math.abs(clamped - zeroPos)
    const trigger = info.exitTrigger
    const word = trigger === 'take_profit' ? 'TAKE PROFIT' : trigger === 'stop_loss' ? 'STOP LOSS' : info.trailingArmed ? 'TRAILING' : 'HOLDING'
    const wordClass = trigger === 'take_profit' || info.trailingArmed ? 'buy' : trigger === 'stop_loss' ? 'sell' : ''
    const pnlClass = netPnl === null ? '' : netPnl >= 0 ? 'positive' : 'negative'
    const basisWord = rawMode ? 'raw price' : 'net'
    const text = trigger === 'take_profit'
      ? `Take profit reached. Sold 100% of ${asset} at ${percent(netPnl)} net${rawMode && info.rawPnlPercent !== null ? ` (${percent(info.rawPnlPercent)} raw)` : ''}${barPeak !== null && trailPct > 0 ? ` · peak ${percent(barPeak)}` : ''}.`
      : trigger === 'stop_loss'
        ? `Stop loss reached. Sold 100% of ${asset} at ${percent(netPnl)} net${rawMode && info.rawPnlPercent !== null ? ` (${percent(info.rawPnlPercent)} raw)` : ''}.`
        : info.trailingArmed
          ? `Trailing TP armed (peak ${percent(barPeak)} ${basisWord}). Auto-sells 100% if ${basisWord} drops to ${percent(barFloor)}.`
          : trailPct > 0
            ? `Holding ${asset}. Arms ${trailLabel}% trailing stop at +${tpLabel}% ${basisWord}, or exits at −${slLabel}% SL.`
            : `Holding ${asset}. Auto-sells 100% at +${tpLabel}% TP or −${slLabel}% SL (${basisWord}).`
    const rightLabel = info.trailingArmed && barFloor !== null
      ? `Floor ${percent(barFloor)}`
      : trailPct > 0 ? `Arm +${tpLabel}%` : `TP +${tpLabel}%`
    return <section className="panel decision-panel">
      <div className="panel-heading"><h2><Zap size={17} /> Latest decision</h2><span className={`tiny-dot ${old || !run ? 'muted-dot' : ''}`} /></div>
      <div className="decision-main">
        <div>
          <span className="eyebrow">{trigger ? 'RULE EXIT' : info.trailingArmed ? 'TRAILING ARMED' : rawMode ? '4H ATR MONITOR' : 'POSITION MONITOR'} · {asset}</span>
          <div className={`decision-word ${wordClass}`}>
            {word}
            {trigger === 'take_profit' || info.trailingArmed ? <ArrowUpRight size={26} /> : trigger === 'stop_loss' ? <ArrowDownLeft size={26} /> : null}
          </div>
        </div>
        <div className={`decision-confidence ${pnlClass}`}>
          {netPnl === null ? '—' : percent(netPnl)}
          <span>{info.live ? 'live net PnL' : 'net PnL'}</span>
        </div>
      </div>
      <div className="confidence-bars">
        <div className="confidence-row">
          <div>
            <span className="negative">SL −{slLabel}%</span>
            <span className="muted">{rawMode && info.rawPnlPercent !== null ? `Raw ${percent(info.rawPnlPercent)}` : `Entry ${unitPrice(info.entryPrice, currency)}`}</span>
            <span className="positive">{rightLabel}</span>
          </div>
          <div className="confidence-track pnl-track">
            <span className={barMetric !== null && barMetric < 0 ? 'sell' : 'buy'} style={{ left: `${fillLeft}%`, width: `${fillWidth}%` }} />
            <i style={{ left: `${zeroPos}%` }} />
          </div>
        </div>
      </div>
      <div className="threshold-note">
        <span className="threshold-mark" />
        {info.trailingArmed
          ? `Peak ${percent(barPeak)} · Floor ${percent(barFloor)} · ${trailLabel}% trail (${basisWord})`
          : info.entryUsdt !== null ? `Cost ${fmtMoney(info.entryUsdt)}${info.atr4hPercent ? ` · 4h ATR ${info.atr4hPercent.toFixed(2)}%` : ''} · Gemini skipped` : 'Deterministic exit monitor · Gemini skipped'}
      </div>
      <div className="decision-result"><div><span className="muted">Outcome</span><Badge action={run?.action} /></div><p>{text}</p></div>
      <button className="decision-footer" onClick={() => run && onDetails(run)} disabled={!run}><span><Clock3 size={13} />{age(runTime(run), now)}{old ? ' · Awaiting update' : ''}</span><ArrowRight size={15} /></button>
    </section>
  }

  // Mode 2: 12h Macro Gate Blocked (Flat, 0 entry calls)
  const gate = swingGateInfo(run)
  if (isGateBlockedRun(run) && gate) {
    const p12 = gate.buy12h
    const minPct = (gate.min * 100).toFixed(0)
    return <section className="panel decision-panel">
      <div className="panel-heading"><h2><Zap size={17} /> Latest decision</h2><span className={`tiny-dot ${old || !run ? 'muted-dot' : ''}`} /></div>
      <div className="decision-main">
        <div>
          <span className="eyebrow">12H MACRO GATE · {asset}</span>
          <div className="decision-word">STAND DOWN <ShieldCheck size={24} /></div>
        </div>
        <div className="decision-confidence negative">
          {p12 === null ? '—' : `${(p12 * 100).toFixed(1)}%`}
          <span>12h buy</span>
        </div>
      </div>
      <div className="confidence-bars">
        <div className="confidence-row">
          <div><span>12h Gate Buy</span><strong>{p12 === null ? '—' : `${(p12 * 100).toFixed(1)}%`}</strong></div>
          <div className="confidence-track">
            <span className="sell" style={{ width: `${(p12 ?? 0) * 100}%` }} />
            <Hint text={`${minPct}% gate threshold`}><i style={{ left: `${gate.min * 100}%` }} /></Hint>
          </div>
        </div>
      </div>
      <div className="threshold-note">
        <span className="threshold-mark" />
        12h closed candle below {minPct}% · 1h &amp; 15m entry calls skipped{gate.cached ? ' (cached)' : ''}
      </div>
      <div className="decision-result">
        <div><span className="muted">Outcome</span><Badge action={run?.action} /></div>
        <p>Macro trend filter is red. Staying 100% in {currency} until the closed 12h candle reaches &ge;{minPct}%.</p>
      </div>
      <button className="decision-footer" onClick={() => run && onDetails(run)} disabled={!run}><span><Clock3 size={13} />{age(runTime(run), now)}{old ? ' · Awaiting update' : ''}</span><ArrowRight size={15} /></button>
    </section>
  }

  // Mode 3: Flat Entry Evaluation (12h open + 1h/15m OR legacy 5m/15m)
  const buy = number(run?.buy_probability), sell = number(run?.sell_probability)
  const baseThreshold = number(session?.probability_threshold)
  const effectiveThreshold = gate?.requiredEntry ?? baseThreshold
  const winning = buy !== null && sell !== null ? Math.max(buy, sell) : null
  const mtf = mtfInfo(run)
  const primaryTf = mtf?.primaryTimeframe || '5m'
  const confirmTf = mtf?.timeframe || '15m'
  const thresholdPct = effectiveThreshold === null ? null : amount(effectiveThreshold * 100, 2).replace(/\.?0+$/, '')
  const floorPct = effectiveThreshold === null ? null : amount(Math.max(0, ((effectiveThreshold - 1 / 3) / (2 / 3)) * 100), 1).replace(/\.?0+$/, '')
  const thresholdNote = gate && gate.buy12h !== null && thresholdPct !== null
    ? `12h gate ${(gate.buy12h * 100).toFixed(1)}% → dynamic Buy bar ${thresholdPct}%`
    : thresholdPct === null
      ? 'Confidence threshold set by session'
      : mtf ? `${thresholdPct}% blended Buy required to enter` : `${thresholdPct}% required to enter`
  const text = !run
    ? 'Waiting for the first decision.'
    : run.action === 'ERROR'
      ? reasonLabels[run.error_code] || 'This run could not complete.'
      : run.action === 'SKIP'
        ? reasonLabels[run.skip_reason] || 'Trade skipped by execution rules.'
        : run.action === 'HOLD'
          ? (gate ? `Entry Buy score did not reach the dynamic ${thresholdPct}% threshold.` : 'Neither signal reached the confidence threshold.')
          : `${amount(number(run.trade_fraction) * 100, 1)}% of ${run.action === 'BUY' ? `available ${currency}` : `${asset} holdings`} allocated.`

  return <section className="panel decision-panel">
    <div className="panel-heading"><h2><Zap size={17} /> Latest decision</h2><span className={`tiny-dot ${old || !run ? 'muted-dot' : ''}`} /></div>
    <div className="decision-main">
      <div>
        <span className="eyebrow">{mtf?.checked ? `MTF SIGNAL (${primaryTf.toUpperCase()} + ${confirmTf.toUpperCase()})` : 'MODEL SIGNAL'}{run && ` · ${asset}`}</span>
        <div className={`decision-word ${String(run?.selected_signal || '').toLowerCase()}`}>
          {run?.selected_signal || (run ? 'Unavailable' : 'Awaiting data')}
          {run?.selected_signal === 'BUY' ? <ArrowUpRight size={30} /> : run?.selected_signal === 'SELL' ? <ArrowDownLeft size={30} /> : null}
        </div>
      </div>
      <div className="decision-confidence">{winning === null ? '—' : `${(winning * 100).toFixed(1)}%`}<span>{mtf?.checked ? 'blended' : 'confidence'}</span></div>
    </div>
    <div className="confidence-bars">{[['Buy', buy], ['Sell', sell]].map(([label, value]) => <div className="confidence-row" key={label}><div><span>{label}</span><strong>{value === null ? '—' : `${(value * 100).toFixed(1)}%`}</strong></div><div className="confidence-track"><span className={label.toLowerCase()} style={{ width: `${(value ?? 0) * 100}%` }} />{effectiveThreshold !== null && <Hint text={`${thresholdPct}% threshold`}><i style={{ left: `${effectiveThreshold * 100}%` }} /></Hint>}</div></div>)}</div>
    {mtf && <div className="mtf-breakdown" aria-label="Multi-timeframe buy score breakdown">
      <div className="mtf-cell">
        <span>{primaryTf} Buy · ⅔</span>
        <strong className={mtf.buyPrimary !== null && effectiveThreshold !== null && mtf.buyPrimary >= effectiveThreshold ? 'positive' : ''}>
          {mtf.buyPrimary === null ? '—' : `${(mtf.buyPrimary * 100).toFixed(1)}%`}
        </strong>
      </div>
      <div className="mtf-cell">
        <span>{confirmTf} Buy · ⅓</span>
        {mtf.checked && mtf.buyConfirm !== null ? (
          <strong className={mtf.buyConfirm >= 0.5 ? 'positive' : 'negative'}>
            {(mtf.buyConfirm * 100).toFixed(1)}%
          </strong>
        ) : (
          <strong className="mtf-skipped">Skipped{floorPct ? <small>{primaryTf} &lt; {floorPct}%</small> : null}</strong>
        )}
      </div>
    </div>}
    <div className="threshold-note"><span className="threshold-mark" />{thresholdNote}</div>
    <div className="decision-result"><div><span className="muted">Outcome</span><Badge action={run?.action} /></div>{run?.rotation && <p className="rotation-note">{hasExit(run) ? `Sold all ${baseAsset(run.rotation.from_symbol)} for ${currency}.` : `Switched from ${baseAsset(run.rotation.from_symbol)} while flat.`} Evaluating {asset}.</p>}<p>{text}</p></div>
    <button className="decision-footer" onClick={() => run && onDetails(run)} disabled={!run}><span><Clock3 size={13} />{age(runTime(run), now)}{old ? ' · Awaiting update' : ''}</span><ArrowRight size={15} /></button>
  </section>
}

export function Allocation({ values, asset, currency = 'USDT' }) {
  const allocation = values.allocation
  const fmtMoney = val => money(val, currency === 'IDR' ? 0 : 2, currency)
  return <section className="panel allocation-panel"><div className="panel-heading"><h2>Asset allocation</h2><Layers3 size={16} className="muted" /></div>
    <div className="allocation-body"><div className={`donut ${allocation === null ? 'empty-donut' : ''}`} style={{ '--allocation': `${allocation ?? 0}%` }} role="img" aria-label={allocation === null ? 'Allocation unavailable' : `${allocation.toFixed(1)}% ${asset || 'crypto'}, ${(100 - allocation).toFixed(1)}% cash`}><div><CoinIcon key={asset} asset={asset} className="donut-icon" size={16} bare /><strong>{allocation === null ? '—' : `${allocation.toFixed(1)}%`}</strong><span>in {asset || 'crypto'}</span></div></div>
    <div className="allocation-legend"><div><i className="orange-dot" /><span>Asset value<strong>{fmtMoney(values.assetValue)}</strong></span><small>{asset || '—'}</small></div><div><i className="cash-dot" /><span>Available cash<strong>{fmtMoney(values.cash)}</strong></span><small>{currency}</small></div></div></div>
    <p className="panel-footnote">{asset ? `Allocation moves with trades and the ${asset} price.` : `The session starts entirely in ${currency}.`}</p>
  </section>
}

function csvEscape(value) {
  const text = String(value ?? '')
  const safe = /^[=+@]|^-(?!\d+(\.\d+)?$)/.test(text) ? "'" + text : text
  return `"${safe.replaceAll('"', '""')}"`
}

function downloadCsv(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8;' }))
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function exportRuns(runs) {
  const rotationFields = ['from_symbol', 'quantity', 'fill_price', 'quote_observed_at', 'notional_usdt',
    'fee_rate', 'fee_usdt', 'cash_before', 'cash_after']
  const fields = ['decision_at', 'recorded_at', 'quote_observed_at', 'snapshot_at', 'candle_open_at',
    'candle_close_at', 'last_candle_is_closed', 'symbol', 'action', 'selected_signal', 'buy_probability',
    'sell_probability', 'fill_price', 'quantity_asset', 'notional_usdt', 'fee_asset', 'fee_amount',
    'fee_equivalent_usdt', 'openrouter_cost_usd', 'cash_before', 'asset_before', 'cash_after', 'asset_after',
    'mark_price', 'model_id', 'skip_reason', 'error_code', ...rotationFields.map(key => 'rotation_' + key),
    'position_mode', 'exit_basis', 'entry_price', 'entry_usdt', 'raw_pnl_percent', 'peak_raw_percent',
    'net_pnl_usdt', 'net_pnl_percent', 'peak_net_pnl_percent',
    'trailing_armed', 'trailing_floor_percent', 'exit_trigger',
    'atr_4h_percent', 'take_profit_percent', 'trailing_stop_percent', 'stop_loss_percent',
    'gate_12h_blocked', 'buy_probability_12h', 'required_entry_threshold',
    'mtf_checked', 'buy_probability_1h', 'buy_probability_5m', 'buy_probability_15m',
    'top_gainers_window', 'switch_lead_threshold', 'leader_relative_lead', 'active_pair_rank', 'top_gainers']
  const text = [fields.join(','), ...runs.map(run => {
    const record = { ...run, decision_at: runTime(run), snapshot_at: run.indicators?.snapshot_at,
      candle_open_at: run.indicators?.candle_open_at, last_candle_is_closed: run.indicators?.last_candle_is_closed }
    for (const key of rotationFields) record['rotation_' + key] = run.rotation?.[key]
    for (const key of ['position_mode', 'exit_basis', 'entry_price', 'entry_usdt', 'raw_pnl_percent', 'peak_raw_percent',
      'net_pnl_usdt', 'net_pnl_percent', 'peak_net_pnl_percent', 'trailing_armed', 'trailing_floor_percent',
      'exit_trigger', 'atr_4h_percent', 'take_profit_percent', 'trailing_stop_percent', 'stop_loss_percent',
      'gate_12h_blocked', 'buy_probability_12h', 'required_entry_threshold',
      'mtf_checked', 'buy_probability_1h', 'buy_probability_5m', 'buy_probability_15m']) record[key] = run.indicators?.[key]
    record.top_gainers_window = rankingWindow(run)
    record.switch_lead_threshold = switchLeadThreshold(run)
    record.leader_relative_lead = relativeLead(run)
    record.active_pair_rank = run.indicators?.active_pair_rank
    record.top_gainers = JSON.stringify(topGainersList(run))
    return fields.map(field => csvEscape(record[field])).join(',')
  })].join('\r\n')
  downloadCsv('trading-decisions.csv', text)
}

function exportTrades(trades) {
  const fields = ['opened_at', 'closed_at', 'duration_minutes', 'symbol', 'status', 'exit_trigger',
    'buy_probability', 'entry_price', 'exit_price', 'entry_value', 'exit_value', 'net_pnl', 'net_pnl_percent']
  const text = [fields.join(','), ...trades.map(trade => {
    const record = {
      opened_at: trade.openedAt,
      closed_at: trade.closedAt,
      duration_minutes: trade.durationMs === null ? '' : Math.round(trade.durationMs / 60000),
      symbol: trade.symbol,
      status: trade.status,
      exit_trigger: trade.exitTrigger,
      buy_probability: trade.buyProbability,
      entry_price: trade.entryPrice,
      exit_price: trade.exitPrice,
      entry_value: trade.entryUsdt,
      exit_value: trade.exitUsdt,
      net_pnl: trade.netPnlUsdt,
      net_pnl_percent: trade.netPnlPercent,
    }
    return fields.map(field => csvEscape(record[field])).join(',')
  })].join('\r\n')
  downloadCsv('trading-trades.csv', text)
}

export function ActivityTable({ runs, compact, loading, hours, currency = 'USDT', onDetails, onInspectChart, onViewAll }) {
  const [filter, setFilter] = useState('ALL')
  const [visible, setVisible] = useState(100)
  const scrollRef = useRef(null)
  const isIdr = currency === 'IDR'
  const fmtMoney = val => money(val, isIdr ? 0 : 2, currency)
  const tradesView = !compact && filter === 'TRADES'
  const trades = tradesView ? pairedTrades(runs) : []
  const closedTrades = tradesView ? trades.filter(t => t.status === 'closed') : []
  const wins = closedTrades.filter(t => t.exitTrigger === 'take_profit' || (t.exitTrigger === null && (t.netPnlUsdt ?? 0) >= 0)).length
  const losses = closedTrades.length - wins
  const winRate = closedTrades.length ? (wins / closedTrades.length) * 100 : null
  const totalPnl = closedTrades.reduce((sum, t) => sum + (t.netPnlUsdt ?? 0), 0)
  const openCount = trades.length - closedTrades.length
  const filtered = filter === 'ALL' ? runs : runs.filter(run => filter === 'SWITCH' ? run.rotation : run.action === filter)
  const items = tradesView ? trades : filtered
  const shown = compact ? items.slice(0, 5) : items.slice(0, visible)
  const hasMore = !compact && shown.length < items.length
  function onScroll(event) {
    if (!hasMore) return
    const el = event.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 140) setVisible(n => n + 100)
  }
  const hasRotations = runs.some(r => r.rotation)
  const tabs = [
    ['ALL', 'All activity'], ['TRADES', 'Trades'], ['BUY', 'Buy'], ['SELL', 'Sell'],
    ['HOLD', 'Hold'], ['SKIP', 'Skip'], ['ERROR', 'Error'],
    ...(hasRotations ? [['SWITCH', 'Pair changes']] : []),
  ]
  return <section className="panel activity-panel"><div className="panel-heading"><div className="heading-with-count"><h2>{compact ? 'Recent activity' : tradesView ? 'Paired trades' : 'All decisions'}</h2><span className="count-label">{tradesView ? trades.length : runs.length}</span></div>{compact ? <button className="text-button" onClick={onViewAll}>View all <ArrowRight size={14} /></button> : <button className="subtle-button" disabled={!items.length} onClick={() => tradesView ? exportTrades(trades) : exportRuns(filtered)}><Download size={14} /> Export CSV</button>}</div>
    {!compact && <div className="table-toolbar"><div className="filter-tabs" aria-label="Filter decisions">{tabs.map(([action, label]) => <button aria-pressed={filter === action} className={filter === action ? 'active' : ''} key={action} onClick={() => { setFilter(action); setVisible(100); if (scrollRef.current) scrollRef.current.scrollTop = 0 }}>{label}</button>)}</div><span className="muted">Last {hours === 168 ? '7 days' : `${hours} hours`}</span></div>}
    {tradesView && trades.length > 0 && <div className="trades-summary">
      <span><strong>{wins}W / {losses}L</strong>{winRate !== null && ` · ${winRate.toFixed(1)}% win rate`}</span>
      <span>Net <strong className={totalPnl >= 0 ? 'positive' : 'negative'}>{totalPnl > 0 ? '+' : ''}{fmtMoney(totalPnl)}</strong></span>
      {openCount > 0 && <span className="muted">{openCount} open</span>}
    </div>}
    {!shown.length ? <Empty title={loading ? 'Loading decisions…' : tradesView ? 'No trades in this period' : filter === 'ALL' ? 'No decisions in this period' : filter === 'SWITCH' ? 'No pair changes in this period' : `No ${filter.toLowerCase()} decisions`}>{loading ? 'Reading the trading journal.' : tradesView ? 'Completed and open Buy → Sell trades will appear here.' : 'Recorded decisions will appear here, including holds and skipped trades.'}</Empty> : <div ref={scrollRef} className={compact ? 'table-scroll' : 'table-scroll table-scroll-tall'} onScroll={compact ? undefined : onScroll}>{tradesView ? <table><thead><tr><th>Opened <span>UTC</span></th><th>Asset</th><th>Result</th><th>Buy %</th><th>Entry → Exit</th><th>Size <span>{currency}</span></th><th>Hold</th><th>Net PnL %</th><th>Net PnL <span>{currency}</span></th><th><span className="sr-only">Details</span></th></tr></thead><tbody>{shown.map(trade => {
      const asset = baseAsset(trade.symbol)
      const isTp = trade.exitTrigger === 'take_profit'
      const isSl = trade.exitTrigger === 'stop_loss'
      const badgeClass = trade.status === 'open' ? 'skip' : isTp ? 'buy' : isSl ? 'sell' : ''
      const badgeText = trade.status === 'open' ? 'OPEN' : isTp ? 'TP' : isSl ? 'SL' : 'CLOSED'
      const pnlClass = trade.netPnlPercent === null ? '' : trade.netPnlPercent > 0 ? 'positive' : trade.netPnlPercent < 0 ? 'negative' : ''
      const targetRun = trade.sellRun || trade.buyRun
      return <tr key={trade.id} className={onInspectChart && targetRun ? 'trade-row' : ''} onClick={onInspectChart && targetRun ? () => onInspectChart(targetRun) : undefined}>
        <td className="time-cell">{dateTime(trade.openedAt)}</td>
        <td className="asset-cell">{asset}</td>
        <td><span className={`badge ${badgeClass}`}>{badgeText}</span></td>
        <td>{trade.buyProbability === null ? '—' : `${(trade.buyProbability * 100).toFixed(1)}%`}</td>
        <td>{unitPrice(trade.entryPrice, currency)} → {trade.status === 'open' ? 'Open' : unitPrice(trade.exitPrice, currency)}</td>
        <td>{fmtMoney(trade.entryUsdt)}</td>
        <td>{trade.status === 'open' ? 'Open' : durationText(trade.durationMs)}</td>
        <td className={pnlClass}>{trade.netPnlPercent === null ? '—' : percent(trade.netPnlPercent)}</td>
        <td className={pnlClass}>{trade.netPnlUsdt === null ? '—' : `${trade.netPnlUsdt > 0 ? '+' : ''}${fmtMoney(trade.netPnlUsdt)}`}</td>
        <td><span className="row-actions">{targetRun && <>
          {onInspectChart && <button className="icon-button row-open" aria-label={`Inspect ${asset} trade on chart`} title="Show on chart" onClick={event => { event.stopPropagation(); onInspectChart(targetRun) }}><CandlestickChart size={15} /></button>}
          <button className="icon-button row-open" aria-label={`View ${asset} trade details`} title="Decision details" onClick={event => { event.stopPropagation(); onDetails(targetRun) }}><ArrowUpRight size={17} /></button>
        </>}</span></td>
      </tr>
    })}</tbody></table> : <table><thead><tr><th>Decision time <span>UTC</span></th><th>Asset</th><th>Action</th><th>Buy %</th><th>Sell %</th><th>Net PnL</th>{!compact && <><th>Quantity</th><th>Fill price</th></>}<th>Value <span>{currency}</span></th><th><span className="sr-only">Details</span></th></tr></thead><tbody>{shown.map(run => {
      const buy = number(run.buy_probability), sell = number(run.sell_probability)
      const activeSignal = run.action !== 'HOLD' && buy !== null && sell !== null
      const buyClass = activeSignal && buy > sell ? 'positive' : ''
      const sellClass = activeSignal && sell > buy ? 'negative' : ''
      const trigger = exitTrigger(run)
      const pnl = number(run.indicators?.net_pnl_percent)
      const pnlClass = pnl === null ? '' : pnl > 0 ? 'positive' : pnl < 0 ? 'negative' : ''
      const gateBlocked = isGateBlockedRun(run)
      const p12 = number(run.indicators?.buy_probability_12h)
      const asset = baseAsset(run.symbol)
      const canChart = Boolean(onInspectChart && (run.action === 'BUY' || run.action === 'SELL'))
      return <tr key={run.id || run.candle_close_at} className={canChart ? 'trade-row' : ''} onClick={canChart ? () => onInspectChart(run) : undefined}>
        <td className="time-cell">{dateTime(runTime(run))}</td>
        <td className="asset-cell">{asset}
          {run.rotation && <small>{hasExit(run) ? 'Sold' : 'From'} {baseAsset(run.rotation.from_symbol)}</small>}
          {gateBlocked && <small>12h {p12 !== null ? `${(p12 * 100).toFixed(0)}%` : 'blocked'}</small>}
        </td>
        <td><Badge action={run.action} /></td>
        <td className={buyClass}>{buy === null ? '—' : `${(buy * 100).toFixed(1)}%`}</td>
        <td className={sellClass}>{sell === null ? '—' : `${(sell * 100).toFixed(1)}%`}</td>
        <td className={pnlClass}>{pnl === null ? '—' : trigger === 'take_profit' ? `TP ${percent(pnl)}` : trigger === 'stop_loss' ? `SL ${percent(pnl)}` : percent(pnl)}</td>
        {!compact && <><td>{decimalText(run.quantity_asset)}</td><td>{unitPrice(run.fill_price, currency)}</td></>}
        <td>{fmtMoney(run.notional_usdt)}</td>
        <td><span className="row-actions">
          {canChart && <button className="icon-button row-open" aria-label={`Inspect ${asset} ${run.action} on chart`} title="Show on chart" onClick={event => { event.stopPropagation(); onInspectChart(run) }}><CandlestickChart size={15} /></button>}
          <button className="icon-button row-open" aria-label={`View ${asset} ${run.action} decision at ${dateTime(runTime(run))} UTC`} title="Decision details" onClick={event => { event.stopPropagation(); onDetails(run) }}><ArrowUpRight size={17} /></button>
        </span></td>
      </tr>
    })}</tbody></table>}</div>}
    <div className="table-footer"><span>{compact ? `Latest decisions · ${hours === 168 ? '7-day' : `${hours}-hour`} view` : hasMore ? `Showing ${shown.length} of ${items.length} ${tradesView ? 'trades' : 'decisions'}` : `${items.length} ${tradesView ? (items.length === 1 ? 'trade' : 'trades') : (items.length === 1 ? 'decision' : 'decisions')}`}</span>{hasMore ? <button className="text-button" onClick={() => setVisible(n => n + 100)}>Load more</button> : <span><span className="small-circle" /> Recorded by Google Apps Script</span>}</div>
  </section>
}
