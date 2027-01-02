import { CircleHelp, Code2, Database, ShieldCheck, SlidersHorizontal, Zap } from 'lucide-react'
import { amount, baseAsset, candleStatus, dateTime, decimalText, feeSummary, inputTime, isGateBlockedRun, isHoldingRun, isSwingStrategy, modelInputs, modelName, money, number, pairLabel, quoteCurrency, rankingVolumePool, rankingWindow, swingGateInfo } from '../lib/portfolio'
import { Empty } from './Panels'

const indicatorLabels = {
  price_last_14: ['Recent candle prices', 'Last 14 completed candles'],
  ema_20: ['EMA · 20', '20-period exponential moving average'], ema_50: ['EMA · 50', '50-period exponential moving average'], ema_100: ['EMA · 100', '100-period exponential moving average'],
  price_vs_ema20_percent: ['Price vs. EMA 20', 'Distance from the 20-period EMA (%)'], price_vs_ema50_percent: ['Price vs. EMA 50', 'Distance from the 50-period EMA (%)'], price_vs_ema100_percent: ['Price vs. EMA 100', 'Distance from the 100-period EMA (%)'],
  rsi_14_last_7: ['RSI · 14', 'Last 7 readings, oldest to newest'], macd_histogram_12_26_9_last_7: ['MACD histogram · 12 / 26 / 9', 'Last 7 readings, oldest to newest'],
  bollinger_middle_20_2: ['Bollinger middle', '20-period SMA'], bollinger_upper_20_2: ['Bollinger upper', 'SMA + 2 standard deviations'], bollinger_lower_20_2: ['Bollinger lower', 'SMA − 2 standard deviations'],
  bollinger_percent_b_20_2: ['Bollinger %B', 'Position between the lower (0) and upper (1) bands'], bollinger_bandwidth_percent_20_2: ['Bollinger bandwidth', 'Band width as a percentage of the middle band'],
  adx_14: ['ADX · 14', 'Trend strength'], positive_di_14: ['+DI · 14', 'Positive directional index'], negative_di_14: ['−DI · 14', 'Negative directional index'], di_delta_14: ['Directional difference', '+DI minus −DI'],
}

export function Indicators({ run, session, onDetails }) {
  const gate = swingGateInfo(run)
  const gateBlocked = isGateBlockedRun(run)
  const primary = modelInputs(run)
  const indicators = Object.keys(primary).length ? primary : (gateBlocked && gate?.indicators12h ? gate.indicators12h : {})
  const showing12h = !Object.keys(primary).length && gateBlocked && Boolean(gate?.indicators12h)
  const timeframe = indicators.timeframe || session?.timeframe
  const forming = !showing12h && run?.indicators?.last_candle_is_closed === false
  return <><div className="section-intro"><span><Database size={15} />{run ? `${showing12h ? 'Closed 12h gate snapshot' : run.indicators?.snapshot_at ? 'Snapshot captured' : 'Candle closed'} ${dateTime(inputTime(run))} UTC` : 'Waiting for market inputs'}</span><span>{timeframe ? `${timeframe} candles` : 'Timeframe unavailable'} · {indicators.instrument || run?.symbol || '—'}</span>{run && <span>{showing12h ? '12h gate blocked · 1h & 15m skipped' : candleStatus(run)}</span>}</div>
    {!Object.keys(indicators).length ? <section className="panel"><Empty title={isHoldingRun(run) ? 'Gemini skipped while holding' : run ? 'No indicators for this run' : 'No model inputs yet'} icon={SlidersHorizontal}>{isHoldingRun(run) ? 'While holding an open position, exits are evaluated deterministically every 1m. Open Activity to inspect the entry run’s Gemini inputs.' : run ? 'Open Activity to inspect inputs for an earlier decision.' : 'Indicator values will appear after the first run.'}</Empty></section> : <div className="indicators-grid">{Object.entries(indicatorLabels).map(([key, [label, description]]) => {
      const value = indicators[key], series = Array.isArray(value)
      return <section className={`panel indicator-card ${series ? 'series-card' : ''}`} key={key}><span className="eyebrow">{label}</span><strong>{decimalText(series ? value[value.length - 1] : value)}</strong><p>{key === 'price_last_14' && forming ? 'Last 14 candles · final candle forming at capture' : description}</p>{series && <div className="series-values">{value.map((item, index) => <span key={index}>{decimalText(item)}</span>)}</div>}</section>
    })}</div>}
    {Object.keys(indicators).length > 0 && <button className="subtle-button raw-button" onClick={() => onDetails(run)}><Code2 size={15} /> View recorded payload</button>}
  </>
}

export function Strategy({ session, run }) {
  const currency = quoteCurrency(session, run?.symbol)
  const isIdr = currency === 'IDR'
  const swing = isSwingStrategy(run, session)
  const fmtMoney = val => money(val, isIdr ? 0 : 2, currency)
  const threshold = number(session?.probability_threshold)
  const min = number(session?.min_trade_fraction), max = number(session?.max_trade_fraction)
  const tp = number(session?.take_profit_percent) ?? (isIdr ? 0.03 : 0.02)
  const trail = number(session?.trailing_stop_percent) ?? (isIdr ? 0.015 : 0)
  const sl = number(session?.stop_loss_percent) ?? (isIdr ? 0.025 : 0.02)
  const tpLabel = amount(tp * 100, 2).replace(/\.?0+$/, '')
  const trailLabel = amount(trail * 100, 2).replace(/\.?0+$/, '')
  const slLabel = amount(sl * 100, 2).replace(/\.?0+$/, '')
  const buyRange = min === null || max === null ? '50–75%' : `${amount(min * 100, 0)}–${amount(max * 100, 0)}%`
  const thresholdLabel = threshold === null ? null : amount(threshold * 100, 2).replace(/\.?0+$/, '')
  const lowThresholdLabel = threshold === null ? null : amount(Math.max(50, threshold * 100 - 5), 2).replace(/\.?0+$/, '')

  if (swing) {
    const activePair = run?.symbol ? pairLabel(run.symbol, session) : 'BTC / IDR'
    const steps = [
      ['01', 'Check closed 12h macro gate (cached 12h)', 'When flat in IDR, every 15m boundary first checks Gemini’s BUY probability on the latest closed 12h Binance BTCUSDT candle (cached for 12 hours, so only 2 calls/day in bear markets). If 12h < 70%, the bot stands down completely and skips entry calls.'],
      ['02', 'Compute dynamic entry bar (75% → 70%)', `Once 12h >= 70%, the required entry score relaxes linearly from ${thresholdLabel || '75'}% down to ${lowThresholdLabel || '70'}% as 12h climbs from 70% to 80% (clamped at ${lowThresholdLabel || '70'}% above 80%). Stronger macro trend allows slightly earlier entries.`],
      ['03', 'Score 1h (⅔) + 15m (⅓) with pruning', 'GAS calculates 1h BTCUSDT indicators and queries Gemini. If even a 100% score on 15m could not reach the dynamic entry bar, 15m is pruned early. Otherwise Gemini scores 15m and blends ⅔ (1h) + ⅓ (15m).'],
      ['04', 'Walk live Tokocrypto BTC_IDR orderbook', `A qualifying BUY allocates ${buyRange} of available IDR (scaled by confidence) and walks Tokocrypto’s live BTC_IDR ask book (top 20 levels) so real bid-ask spread and size-based slippage are baked into the fill price, then deducts the Tokocrypto buy fee (${feeSummary(session)}).`],
      ['05', 'Lock 4h ATR(14) dynamic RAW exit levels', `At entry, GAS computes Wilder ATR(14)% on closed 4h BTCUSDT candles and locks RAW price exit levels for the trade: TP arm = max(+${tpLabel}%, 2.0× ATR), Trail = max(${trailLabel}%, 1.0× ATR), SL = max(−${slLabel}%, 1.5× ATR).`],
      ['06', 'Monitor every 1m & exit 100% cleanly', 'While holding BTC, Gemini is skipped. Every 1m GAS checks live Tokocrypto BTC_IDR bid depth for your exact BTC size against the locked RAW levels (logging HOLD snapshots every 15m). When trailing TP or SL hits, it sells 100% of BTC, deducts Tokocrypto sell fee + PPh 22 tax + CFX, and returns to flat.'],
    ]
    return <div className="strategy-grid">
      <section className="panel strategy-flow">
        <div className="panel-heading"><h2>How a Tokocrypto BTC swing trade works</h2><Zap size={17} /></div>
        {steps.map(([step, title, description]) => <div className="strategy-step" key={step}><span>{step}</span><div><h3>{title}</h3><p>{description}</p></div></div>)}
      </section>
      <section className="panel settings-card">
        <div className="panel-heading"><h2>Current session</h2><ShieldCheck size={16} /></div>
        <dl>{[
          ['Active pair', activePair],
          ['Signal / Execution', 'Binance BTCUSDT / Tokocrypto BTC_IDR'],
          ['Macro gate', 'Closed 12h >= 70% (cached 12h)'],
          ['Entry signal', '⅔ (1h) + ⅓ (15m) · scanned every 15m'],
          ['Dynamic threshold', thresholdLabel ? `${thresholdLabel}% → ${lowThresholdLabel}% (over 12h 70–80%)` : '—'],
          ['Buy size', min === null || max === null ? '—' : `${buyRange} of IDR cash`],
          ['Sell size', '100% of BTC holdings (1m checks)'],
          ['Exit floors (RAW)', `Arm +${tpLabel}% / Trail ${trailLabel}% / SL −${slLabel}%`],
          ['4h ATR scaling', '2.0× arm · 1.0× trail · 1.5× SL (locked at entry)'],
          ['Fee & tax rates', feeSummary(session)],
          ['Initial cash', fmtMoney(session?.initial_cash_usdt)],
          ['Minimum order', fmtMoney(session?.minimum_trade_usdt)],
          ['Model', modelName(run?.model_id) || 'No recorded model'],
          ['Session started', session ? `${dateTime(session.started_at)} UTC` : '—'],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        <p className="panel-footnote">Paper fills walk Tokocrypto’s live BTC_IDR orderbook so spread and slippage are realistic. Fees reflect official Tokocrypto IDR Taker rates without TKO discount (0.2222% buy / 0.4322% sell incl. PPh 22 &amp; CFX).</p>
      </section>
      <div className="strategy-note"><CircleHelp size={18} /><p>This is a public paper-trading module calibrated to Tokocrypto Indonesia’s real BTC_IDR orderbook, tax, and fee rules. No real orders are placed here. Portfolio values are in IDR (Rp); AI costs are tracked separately in USD.</p></div>
    </div>
  }

  const windowLabel = rankingWindow(run) || '24h'
  const volumePool = rankingVolumePool(run) || 20
  const exitSummary = trail > 0
    ? `+${tpLabel}% arm (${trailLabel}% trail) / −${slLabel}% SL (net)`
    : `+${tpLabel}% TP / −${slLabel}% SL (net)`
  const exitTitle = trail > 0
    ? `Trailing TP (+${tpLabel}% / ${trailLabel}% trail) & −${slLabel}% SL`
    : `Deterministic exit (+${tpLabel}% / −${slLabel}%)`
  const exitDescription = trail > 0
    ? `Once net PnL hits +${tpLabel}%, a trailing stop arms ${trailLabel}% behind the peak so strong runners keep climbing while locking in gains. A fixed −${slLabel}% stop loss caps downside. Any exit sells 100% cleanly and unlocks the portfolio at the next ${session?.timeframe || '5m'} candle.`
    : `The minute net PnL reaches +${tpLabel}% (Take Profit) or −${slLabel}% (Stop Loss), GAS sells 100% of the held position at the fresh bid with zero leftover dust and unlocks the portfolio at the next ${session?.timeframe || '5m'} candle.`
  const activePair = run?.symbol ? (baseAsset(run.symbol) ? `${baseAsset(run.symbol)} / USDT` : run.symbol) : 'Awaiting first run'
  return <div className="strategy-grid"><section className="panel strategy-flow"><div className="panel-heading"><h2>How a decision becomes a trade</h2><Zap size={17} /></div>{[
    ['01', 'Filter Top-20 volume → Top 3 gainers', `When the portfolio is 100% in USDT, each run takes CoinGecko’s top 100 by market cap (excluding stablecoins and tokenized commodities), keeps only the top ${volumePool} Binance Spot USDT pairs by ${windowLabel} USDT volume, and sorts them by ${windowLabel} gain to shortlist #1, #2, and #3.`],
    ['02', 'Read all 3 markets in parallel', `Google Apps Script downloads ${session?.timeframe ? `${session.timeframe} ` : ''}Binance spot candles for all 3 podium coins in parallel (including the forming candle at capture time) and calculates their technical indicators. At least 300 candles are required.`],
    ['03', 'Scan Top 3 with Gemini (5m + 15m)', thresholdLabel === null ? 'Gemini evaluates 5m and 15m technical indicators across the top 3 gainers in parallel and blends them (⅔ 5m + ⅓ 15m).' : `Gemini scores all 3 coins’ 5m indicators in parallel. For any coin whose 5m BUY can mathematically reach ${thresholdLabel}%, GAS fetches live 15m candles in parallel, runs a 2nd Gemini call, and blends ⅔ (5m) + ⅓ (15m). The highest BUY score wins and buys if >= ${thresholdLabel}%; otherwise the portfolio stays in USDT.`],
    ['04', 'Size one buy & lock pair', `A qualifying BUY spends ${buyRange} of available cash (scaled by confidence) at a fresh ask and deducts the buy fee. Once holding, pair rotation and extra buys are disabled until the position closes.`],
    ['05', 'Track net PnL every 1m', `While holding, GAS skips ranking and Gemini, checks a fresh Binance bid every 1m, and computes exact net PnL against the opening buy cost after both buy and sell fees (logging HOLD snapshots every ${session?.timeframe || '5m'}).`],
    ['06', exitTitle, exitDescription],
  ].map(([step, title, description]) => <div className="strategy-step" key={step}><span>{step}</span><div><h3>{title}</h3><p>{description}</p></div></div>)}</section>
  <section className="panel settings-card"><div className="panel-heading"><h2>Current session</h2><ShieldCheck size={16} /></div><dl>{[
    ['Active pair', activePair], ['Timeframe', session?.timeframe ? `${session.timeframe} + 15m (⅔ / ⅓) · 1m exits` : '—'], ['Buy confidence', thresholdLabel === null ? '—' : `>= ${thresholdLabel}%`], ['Buy size', min === null || max === null ? '—' : `${buyRange} of cash`], ['Sell size', '100% of holdings'], ['Exit targets', exitSummary], ['Fee rates', feeSummary(session)], ['Initial cash', fmtMoney(session?.initial_cash_usdt)], ['Minimum buy', fmtMoney(session?.minimum_trade_usdt)], ['Model', modelName(run?.model_id) || 'No recorded model'], ['Session started', session ? `${dateTime(session.started_at)} UTC` : '—'],
  ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl><p className="panel-footnote">Entry buys follow Binance quantity and notional limits. Deterministic exits sell 100% of the held balance cleanly.</p></section>
  <div className="strategy-note"><CircleHelp size={18} /><p>This is a public paper-trading portfolio. Trades are simulated and no real orders are placed. Performance includes recorded buy and sell fees. Portfolio values are in USDT. AI costs are tracked separately in USD.</p></div></div>
}
