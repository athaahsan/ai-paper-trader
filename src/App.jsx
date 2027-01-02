import { lazy, Suspense, useEffect, useState } from 'react'
import { Activity, ArrowRight, Coins, ChartNoAxesCombined, ChevronRight, Clock3, Database, ExternalLink, Layers3, LayoutDashboard, Menu, Receipt, RefreshCw, Settings2, ShieldCheck, SlidersHorizontal, Wallet, Zap } from 'lucide-react'
import { Dropdown, Hint } from './components/Controls'
import Market from './components/Market'
import EquityChart from './components/EquityChart'
import { ActivityTable, Allocation, Decision, Stat } from './components/Panels'
import RunDetails from './components/RunDetails'
import { Indicators, Strategy } from './components/Views'
import { useClock, useMarket, useTrader } from './hooks/useTrader'
import { age, apiCost, baseAsset, decimalText, equityPoints, exchangeLabel, feeSummary, isIdrSession, isRunStale, marketQuote, modelName, money, number, pairLabel, percent, portfolio, quoteCurrency, runTime, tradeCount } from './lib/portfolio'
import './App.css'

const MarketChart = lazy(() => import('./components/MarketChart'))
const AdminPage = lazy(() => import('./components/AdminPage'))

function isAdminRoute() {
  return typeof window !== 'undefined' && /^\/admin\/?$/.test(window.location.pathname)
}

const navigation = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'activity', label: 'Activity', icon: Activity },
  { id: 'indicators', label: 'Model inputs', icon: SlidersHorizontal },
  { id: 'strategy', label: 'Strategy', icon: Settings2 },
]
const titles = {
  overview: ['Portfolio overview', 'Live balances, market chart, and the latest run.'],
  activity: ['Decision history', 'Every recorded signal, trade, and position exit.'],
  indicators: ['Model inputs', 'Technical indicators captured for Gemini on the latest run.'],
  strategy: ['Trading strategy', 'Macro gate, dynamic entry threshold, and 4h ATR exit rules.'],
}

export default function App() {
  const [adminMode, setAdminMode] = useState(isAdminRoute)

  useEffect(() => {
    const sync = () => setAdminMode(isAdminRoute())
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])

  const exitAdmin = () => {
    window.history.pushState({}, '', '/')
    setAdminMode(false)
  }

  if (adminMode) {
    return <Suspense fallback={<div className="admin-shell"><main className="admin-main"><section className="panel admin-card admin-center"><p>Loading admin…</p></section></main></div>}>
      <AdminPage onBack={exitAdmin} />
    </Suspense>
  }

  return <Dashboard />
}

function Dashboard() {
  const [view, setView] = useState('overview')
  const [hours, setHours] = useState(24)
  const [menu, setMenu] = useState(false)
  const [selected, setSelected] = useState(null)
  const [chartFocus, setChartFocus] = useState(null)
  const trader = useTrader(hours)
  const { session, latest, runs, costs } = trader
  const currency = quoteCurrency(session, latest?.symbol)
  const isIdr = isIdrSession(session, latest?.symbol)
  const exchange = exchangeLabel(session, latest?.symbol)
  const activeSymbol = latest?.symbol || (isIdr ? 'BTC_IDR' : null)
  const asset = baseAsset(activeSymbol)
  const impliedRate = number(latest?.indicators?.implied_usdt_idr)
  const market = useMarket(activeSymbol, impliedRate)
  const now = useClock()
  const { quote, fresh } = marketQuote(activeSymbol, market, trader.lastMark, now)
  const values = portfolio(session, latest, quote)
  const points = equityPoints(runs)
  if (values.equity !== null && fresh && (!points.length || quote.receivedAt > points[points.length - 1].time) && (!latest || now - Date.parse(runTime(latest)) <= hours * 3600000)) points.push({ time: quote.receivedAt, value: values.equity, symbol: activeSymbol, live: true })
  const trades = tradeCount(runs)
  const stale = isRunStale(latest, session, now)
  const pnlTone = values.pnl === null ? '' : values.pnl >= 0 ? 'positive' : 'negative'
  const fmtMoney = (val, dec) => money(val, dec ?? (isIdr ? 0 : 2), currency)
  const go = next => { setView(next); setMenu(false); window.scrollTo({ top: 0, behavior: 'smooth' }) }
  const focusTrade = run => {
    const at = runTime(run)
    if (!run?.symbol || !at) return
    setChartFocus({ symbol: run.symbol, at, action: run.action, nonce: Date.now() })
    setMenu(false)
    if (view !== 'overview') setView('overview')
  }
  const model = modelName(latest?.model_id)
  const freeGoogleTier = Boolean(latest && model.startsWith('google/') && costs?.openrouterCost === 0 && !costs?.missingOpenrouterCosts)
  const aiCostDetail = <>
    {model && <>{latest?.model_id && model !== latest.model_id
      ? <Hint text={latest.model_id}><span className="stat-model">{model}</span></Hint>
      : <span className="stat-model">{model}</span>}{' · '}</>}
    {costs?.missingOpenrouterCosts
      ? `${costs.missingOpenrouterCosts} runs have no recorded cost`
      : freeGoogleTier
        ? <>Free access via <a href="https://aistudio.google.com/" target="_blank" rel="noreferrer" className="stat-link">Google AI Studio</a> (up to 10,000 req/day)</>
        : 'Since session start · API expense'}
  </>
  const feesLabel = feeSummary(session)
  const feeDetail = feesLabel !== '—'
    ? <><span className="stat-model">{feesLabel}</span> · {isIdr ? 'Includes PPh 22 & CFX' : 'Total recorded fees'}</>
    : 'Total recorded buy & sell fees'
  const syncing = trader.refreshing || (trader.configured && trader.hours !== hours && !trader.error)
  const tradeUrl = asset
    ? (isIdr ? `https://www.tokocrypto.com/trade/${encodeURIComponent(asset)}_IDR` : `https://www.binance.com/en/trade/${encodeURIComponent(asset)}_USDT?type=spot`)
    : null
  return <div className="app-shell">
    <a className="skip-link" href="#main-content">Skip to content</a>
    {menu && <button className="nav-backdrop" aria-label="Close navigation" onClick={() => setMenu(false)} />}
    <aside className={`sidebar ${menu ? 'is-open' : ''}`}><a className="brand" href="#" onClick={event => { event.preventDefault(); go('overview') }}><span className="brand-mark"><ChartNoAxesCombined size={22} strokeWidth={2.3} /></span><span>lab<span className="brand-period">.</span><small>TRADING LAB</small></span></a>
      <nav aria-label="Main navigation">{navigation.map(({ id, label, icon: Icon }) => <button key={id} className={`nav-item ${view === id ? 'active' : ''}`} aria-current={view === id ? 'page' : undefined} onClick={() => go(id)}><Icon size={18} /><span>{label}</span>{view === id && <span className="nav-active-dot" />}</button>)}</nav>
      <div className="sidebar-bottom"><div className="sidebar-status"><Hint text={!latest ? 'Awaiting first run' : stale ? 'Awaiting update' : `Last run ${age(runTime(latest), now).toLowerCase()}`}><span className={`tiny-dot ${!latest || stale || trader.error ? 'muted-dot' : ''}`} /></Hint><div><strong>{!latest ? 'Awaiting first run' : stale ? 'Awaiting update' : 'Bot active'}</strong><small>{exchange}{session?.timeframe ? ` · ${session.timeframe}` : ''}</small></div></div><div className="public-label"><ShieldCheck size={14} /> Public · Read-only</div></div>
    </aside>
    <div className="main-shell"><header className="topbar"><div className="breadcrumb"><button className="icon-button menu-toggle" aria-label="Open navigation" aria-expanded={menu} onClick={() => setMenu(!menu)}><Menu size={20} /></button><span>Trading Lab</span><ChevronRight size={13} /><strong>{navigation.find(item => item.id === view).label}</strong></div><div className="topbar-right"><span className="paper-pill"><span /> Paper trading</span>{asset && tradeUrl && <><span className="topbar-divider" /><a href={tradeUrl} target="_blank" rel="noreferrer" className="market-link">{pairLabel(activeSymbol, session)} <ExternalLink size={12} /></a></>}</div></header>
      <main id="main-content"><div className="page-heading"><div><div className="eyebrow">AI / {exchange.toUpperCase()}</div><h1>{titles[view][0]}</h1><p>{titles[view][1]}</p></div><button className="subtle-button refresh-button" onClick={trader.refresh} disabled={!trader.configured || trader.refreshing}><RefreshCw size={14} className={trader.refreshing ? 'spin' : ''} /> Refresh</button></div>
        {!trader.configured && <div className="notice setup-notice"><Database size={19} /><div><strong>{trader.configurationError === 'missing' ? 'Ready to connect' : 'Connection settings need attention'}</strong><p>{trader.configurationError === 'missing' ? 'The portfolio will appear when the data connection is configured.' : 'The dashboard needs a valid Supabase project URL and public key.'}</p></div><span>Awaiting data</span></div>}
        {trader.error && <div className="notice error-notice" role="alert"><Activity size={18} /><div><strong>Portfolio updates are unavailable</strong><p>{trader.syncedAt ? 'Showing the last successful snapshot. ' : ''}{trader.error}</p></div><button className="text-button" onClick={trader.refresh}>Retry <RefreshCw size={14} /></button></div>}
        {trader.configured && !trader.loading && !trader.error && !session && <div className="notice"><Clock3 size={18} /><p>No public trading session is available yet. The dashboard will update when one appears.</p></div>}
        {(view === 'overview' || view === 'indicators') && <Market run={latest} session={session} quote={quote} fresh={fresh} now={now} />}
        {view === 'overview' && <><div className="stats-grid">
          <Stat label="Portfolio value" value={fmtMoney(values.equity)}
            detail={values.asset === 0 ? `Fully in ${currency}` : quote ? `Valued at ${fresh ? 'live' : 'last known'} ${asset} price` : 'Awaiting valuation'} icon={Wallet} />
          <Stat label="Net profit / loss" value={values.pnl === null ? '—' : `${values.pnl > 0 ? '+' : ''}${fmtMoney(values.pnl)}`}
            detail={<><span className={pnlTone}>{percent(values.returnPercent)}</span> since session start</>} icon={ChartNoAxesCombined} tone={pnlTone} />
          <Stat label="Available cash" value={fmtMoney(values.cash)} detail={values.asset > 0 ? `${currency} · reserved until position closes` : `${currency} · ready for the next buy`} icon={Layers3} />
          <Stat label={asset ? `${asset} holdings` : 'Asset holdings'} value={decimalText(values.asset)}
            detail={values.assetValue === null ? 'Awaiting valuation' : `${fmtMoney(values.assetValue)} at current valuation`} icon={Coins} />
        </div>
          <div className="costs-grid" aria-label="Session costs"><Stat label="Cumulative fees & tax" value={fmtMoney(costs?.tradingFees, isIdr ? 0 : 4)} suffix={currency} detail={feeDetail} icon={Receipt} /><Stat label="AI cost" value={apiCost(costs?.openrouterCost)} suffix="USD" detail={aiCostDetail} icon={Zap} /></div>
          <div className="primary-grid"><section className="panel performance-panel"><div className="panel-heading"><div><h2>Portfolio performance</h2><p>Value over time, including recorded fees</p></div><div className="range-tabs" aria-label="Time range">{[[6, '6H'], [24, '24H'], [168, '7D']].map(([value, label]) => <button key={value} aria-pressed={hours === value} className={hours === value ? 'active' : ''} onClick={() => setHours(value)}>{label}</button>)}</div></div><div className="chart-summary"><span className="legend-line" /> Portfolio value <span className="chart-currency">{currency}</span>{syncing && <span className="chart-updating">Updating…</span>}</div><EquityChart points={points} loading={trader.loading} currency={currency} /><div className="chart-footer"><span><span className="small-circle orange-dot" /> {points.length ? 'Recorded valuations + latest available value' : 'Waiting for recorded valuations'}</span><span>UTC</span></div></section><Decision run={latest} session={session} quote={quote} now={now} onDetails={setSelected} /></div>
          {latest && <Suspense fallback={<div className="panel panel-heading">Loading market chart…</div>}>
            <MarketChart key={`${session.id}:${session.timeframe}`} active={latest.symbol} rows={trader.events} latest={latest} session={session} timeframe={session.timeframe} focus={chartFocus} />
          </Suspense>}
          <div className="secondary-grid"><ActivityTable runs={runs} compact loading={trader.loading} hours={trader.hours || hours} currency={currency} onDetails={setSelected} onInspectChart={focusTrade} onViewAll={() => go('activity')} /><Allocation asset={asset} values={values} currency={currency} /></div>
          <div className="overview-footnote"><ShieldCheck size={15} /><p>Paper-trading simulation on {exchange}.<span>{trades} trades across {runs.length} decisions in this view.</span></p><button className="text-button" onClick={() => go('strategy')}>View strategy <ArrowRight size={14} /></button></div>
        </>}
        {view === 'activity' && <><div className="activity-summary"><div><span className="eyebrow">IN THIS PERIOD</span><strong>{runs.length} <span>decisions</span><i /> {trades} <span>trades</span></strong></div><div className="range-select">
          Time range
          <Dropdown label="Time range" value={String(hours)} onChange={value => setHours(Number(value))} options={[
            { value: '6', label: 'Last 6 hours' },
            { value: '24', label: 'Last 24 hours' },
            { value: '168', label: 'Last 7 days' },
          ]} />
        </div></div><ActivityTable runs={runs} loading={trader.loading} hours={trader.hours || hours} currency={currency} onDetails={setSelected} onInspectChart={focusTrade} /></>}
        {view === 'indicators' && <Indicators run={latest} session={session} onDetails={setSelected} />}
        {view === 'strategy' && <Strategy session={session} run={latest} />}
        {trader.totalInRange > runs.length && <p className="coverage-note">Showing the latest {runs.length} of {trader.totalInRange} decisions in this period. Choose a shorter range to see every record.</p>}
        <footer className="page-footer"><span>lab<span className="brand-period">.</span> <span className="footer-label">{exchange} · Paper trading</span></span><span className="sync-status"><span className={`tiny-dot ${trader.configured && !trader.error && trader.syncedAt ? '' : 'muted-dot'}`} />{!trader.configured ? 'Not connected' : trader.error ? 'Updates interrupted' : trader.loading ? 'Connecting…' : `${trader.connection === 'realtime' ? 'Realtime connected' : 'Polling every 30s'} · synced ${age(trader.syncedAt, now).toLowerCase()}`}</span></footer>
      </main>
    </div>
    {selected && <RunDetails run={selected} session={session} onClose={() => setSelected(null)} />}
  </div>
}
