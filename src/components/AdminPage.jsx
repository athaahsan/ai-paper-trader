import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, ArrowLeft, ChartNoAxesCombined, Check, CheckCircle2, Copy, Eye, EyeOff, KeyRound, Lock, LogOut, RefreshCw, RotateCcw, Save, ShieldCheck, SlidersHorizontal } from 'lucide-react'
import { ADMIN_TABLE, configurationError, getAdminSupabase, RUN_TABLE, SESSION_TABLE } from '../lib/supabase'
import { isSettingsDirty, sessionToSettingsForm, validateNewSession, validateSessionSettings } from '../lib/adminSettings'
import { baseAsset, dateTime, isIdrSession, money, number, quoteCurrency } from '../lib/portfolio'

const SESSION_FIELDS = 'id,name,started_at,timeframe,quote_currency,initial_cash_usdt,probability_threshold,min_trade_fraction,max_trade_fraction,minimum_trade_usdt,buy_fee_rate,sell_fee_rate,take_profit_percent,trailing_stop_percent,stop_loss_percent'
const CONFIDENCE_PRESETS = ['70', '72', '73', '74', '75', '76', '78']
const TOKOCRYPTO_SWING_PRESET = {
  probabilityThresholdPct: '75',
  minTradePct: '50',
  maxTradePct: '75',
  takeProfitPct: '3',
  trailingStopPct: '1.5',
  stopLossPct: '2.5',
  buyFeePct: '0.2222',
  sellFeePct: '0.4322',
}

function friendlyError(error) {
  const msg = error?.message || 'Request failed.'
  if (/quote_currency/i.test(msg)) {
    return 'Database does not have quote_currency yet. Run supabase/migrations/20270102180000_tokocrypto_btc_swing.sql in Supabase first.'
  }
  if (/trailing_stop_percent/i.test(msg)) {
    return 'Database does not have trailing_stop_percent yet. Run supabase/migrations/20261231090000_trailing_tp.sql in Supabase first.'
  }
  if (/probability_threshold_check/i.test(msg)) {
    return 'Database still locks confidence at 67%. Run supabase/migrations/20261231080000_admin_controls.sql in Supabase first.'
  }
  if (/row-level security|permission denied|42501/i.test(msg)) {
    return 'Write blocked by Supabase RLS. Make sure the admin migration ran and your User UID is in ai_paper_trader_admins.'
  }
  return msg
}

function PercentField({ id, label, hint, value, onChange, error, suffix = '%', inputMode = 'decimal', children }) {
  return <div className="admin-field">
    <label htmlFor={id}>{label}</label>
    <div className={`admin-input-wrap ${error ? 'has-error' : ''}`}>
      <input id={id} type="text" inputMode={inputMode} value={value}
        onChange={event => onChange(event.target.value)} autoComplete="off" spellCheck="false" />
      {suffix && <span className="admin-suffix">{suffix}</span>}
    </div>
    {error ? <p className="admin-field-error">{error}</p> : hint ? <p className="admin-field-hint">{hint}</p> : null}
    {children}
  </div>
}

export default function AdminPage({ onBack }) {
  const client = getAdminSupabase()
  const [authState, setAuthState] = useState(() => ({
    loading: Boolean(client),
    user: null,
    isAdmin: false,
    adminCheckError: null,
  }))
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [authError, setAuthError] = useState(null)
  const [copiedUid, setCopiedUid] = useState(false)

  const [session, setSession] = useState(null)
  const [latest, setLatest] = useState(null)
  const [loadingData, setLoadingData] = useState(false)
  const [dataError, setDataError] = useState(null)

  const [form, setForm] = useState(() => sessionToSettingsForm(null))
  const [saving, setSaving] = useState(false)
  const [saveNotice, setSaveNotice] = useState(null)
  const [saveError, setSaveError] = useState(null)

  const [freshForm, setFreshForm] = useState({ name: 'Tokocrypto BTC Swing (IDR)', initialCashUsdt: '10000000' })
  const [confirmFresh, setConfirmFresh] = useState(false)
  const [creatingFresh, setCreatingFresh] = useState(false)
  const [freshNotice, setFreshNotice] = useState(null)
  const [freshError, setFreshError] = useState(null)

  useEffect(() => {
    const previous = document.title
    document.title = 'Admin · Trading Lab'
    return () => { document.title = previous }
  }, [])

  const loadTradingState = useCallback(async () => {
    if (!client) return
    setLoadingData(true)
    setDataError(null)
    try {
      const { data: sessions, error: sErr } = await client.from(SESSION_TABLE)
        .select(SESSION_FIELDS)
        .order('started_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
      if (sErr) throw sErr
      const active = sessions?.[0] || null
      setSession(active)
      if (active) {
        setForm(sessionToSettingsForm(active))
        const defaultCash = active.quote_currency === 'IDR' ? '10000000' : '1000'
        setFreshForm({ name: active.name || 'Tokocrypto BTC Swing (IDR)', initialCashUsdt: String(active.initial_cash_usdt || defaultCash) })
        const { data: runs, error: rErr } = await client.from(RUN_TABLE)
          .select('id,symbol,action,candle_close_at,cash_after,asset_after,recorded_at')
          .eq('session_id', active.id)
          .order('candle_close_at', { ascending: false })
          .limit(1)
        if (rErr) throw rErr
        setLatest(runs?.[0] || null)
      } else {
        setLatest(null)
      }
    } catch (error) {
      setDataError(friendlyError(error))
    } finally {
      setLoadingData(false)
    }
  }, [client])

  const verifyUser = useCallback(async user => {
    if (!client || !user) {
      setAuthState({ loading: false, user: null, isAdmin: false, adminCheckError: null })
      return
    }
    const { data, error } = await client.from(ADMIN_TABLE)
      .select('user_id')
      .eq('user_id', user.id)
      .maybeSingle()
    if (error) {
      setAuthState({
        loading: false,
        user,
        isAdmin: false,
        adminCheckError: /does not exist|schema cache|42P01/i.test(error.message)
          ? 'Admin table not found yet. Run supabase/migrations/20261231080000_admin_controls.sql in Supabase SQL Editor first.'
          : error.message,
      })
      return
    }
    const isAdmin = Boolean(data?.user_id)
    setAuthState({ loading: false, user, isAdmin, adminCheckError: null })
    if (isAdmin) void loadTradingState()
  }, [client, loadTradingState])

  useEffect(() => {
    if (!client) return
    let active = true
    client.auth.getSession().then(({ data }) => {
      if (active) void verifyUser(data.session?.user || null)
    })
    const { data: listener } = client.auth.onAuthStateChange((_event, nextSession) => {
      if (active) void verifyUser(nextSession?.user || null)
    })
    return () => {
      active = false
      listener.subscription.unsubscribe()
    }
  }, [client, verifyUser])

  async function handleSignIn(event) {
    event.preventDefault()
    if (!client || signingIn) return
    setAuthError(null)
    setSigningIn(true)
    try {
      const { error } = await client.auth.signInWithPassword({
        email: email.trim(),
        password,
      })
      if (error) throw error
      setPassword('')
    } catch (error) {
      setAuthError(error?.message || 'Sign-in failed.')
    } finally {
      setSigningIn(false)
    }
  }

  async function handleSignOut() {
    if (!client) return
    await client.auth.signOut()
    setSession(null)
    setLatest(null)
    setSaveNotice(null)
    setFreshNotice(null)
    setConfirmFresh(false)
  }

  async function handleCopyUid(uid) {
    try {
      await navigator.clipboard.writeText(uid)
      setCopiedUid(true)
      setTimeout(() => setCopiedUid(false), 1800)
    } catch { /* clipboard unavailable */ }
  }

  const updateField = (key, value) => {
    setForm(prev => ({ ...prev, [key]: value }))
    setSaveNotice(null)
    setSaveError(null)
    setConfirmFresh(false)
  }

  const currency = quoteCurrency(session, latest?.symbol)
  const isIdr = isIdrSession(session, latest?.symbol)
  const tf = session?.timeframe || '15m'
  const fmtMoney = val => money(val, isIdr ? 0 : 2, currency)
  const validation = validateSessionSettings(form)
  const dirty = isSettingsDirty(form, session)

  async function handleSave(event) {
    event.preventDefault()
    if (!client || !session || saving) return
    setSaveNotice(null)
    setSaveError(null)
    if (!validation.ok) return
    setSaving(true)
    try {
      const { data, error } = await client.from(SESSION_TABLE)
        .update(validation.payload)
        .eq('id', session.id)
        .select(SESSION_FIELDS)
        .single()
      if (error) throw error
      setSession(data)
      setForm(sessionToSettingsForm(data))
      setSaveNotice(`Saved to Supabase. Entry rules & ATR floors apply on the next ${tf} flat scan (open trades keep their entry-locked ATR levels).`)
    } catch (error) {
      setSaveError(friendlyError(error))
    } finally {
      setSaving(false)
    }
  }

  const freshValidation = validateNewSession(freshForm, form, session)

  async function handleCreateFresh() {
    if (!client || creatingFresh || !freshValidation.ok) return
    setFreshError(null)
    setFreshNotice(null)
    setCreatingFresh(true)
    try {
      const { data, error } = await client.from(SESSION_TABLE)
        .insert(freshValidation.payload)
        .select(SESSION_FIELDS)
        .single()
      if (error) throw error
      setSession(data)
      setLatest(null)
      setForm(sessionToSettingsForm(data))
      setConfirmFresh(false)
      setSaveNotice(null)
      const nextCurr = quoteCurrency(data)
      setFreshNotice(`Started fresh ${money(data.initial_cash_usdt, nextCurr === 'IDR' ? 0 : 2, nextCurr)} session. GAS will pick it up on the next ${data.timeframe} boundary.`)
    } catch (error) {
      setFreshError(friendlyError(error))
    } finally {
      setCreatingFresh(false)
    }
  }

  const holdingAsset = latest && number(latest.asset_after) > 0 ? baseAsset(latest.symbol) || latest.symbol : null

  return <div className="admin-shell">
    <header className="admin-topbar">
      <div className="admin-topbar-left">
        <a className="admin-brand" href="/" onClick={event => { event.preventDefault(); onBack() }}>
          <span className="brand-mark"><ChartNoAxesCombined size={18} strokeWidth={2.3} /></span>
          <span>lab<span className="brand-period">.</span></span>
        </a>
        <span className="admin-badge"><Lock size={11} /> Admin</span>
      </div>
      <div className="admin-topbar-actions">
        <a className="subtle-button" href="/" onClick={event => { event.preventDefault(); onBack() }}>
          <ArrowLeft size={14} /> Dashboard
        </a>
        {authState.user && <button className="subtle-button" onClick={handleSignOut}>
          <LogOut size={14} /> Sign out
        </button>}
      </div>
    </header>

    <main className="admin-main">
      {configurationError && <div className="notice error-notice" role="alert">
        <AlertTriangle size={18} />
        <div>
          <strong>Supabase is not configured</strong>
          <p>Check SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in your environment.</p>
        </div>
      </div>}

      {!configurationError && authState.loading && <section className="panel admin-card admin-center">
        <RefreshCw size={18} className="spin" />
        <p>Checking session…</p>
      </section>}

      {!configurationError && !authState.loading && !authState.user && <section className="panel admin-card admin-login-card">
        <div className="admin-card-head">
          <div>
            <span className="eyebrow">SUPABASE AUTH</span>
            <h1>Bot controls</h1>
            <p>Sign in with your Supabase Auth email and password to tweak strategy parameters on mobile.</p>
          </div>
          <KeyRound size={20} className="admin-head-icon" />
        </div>
        {authError && <div className="notice error-notice" role="alert">
          <AlertTriangle size={16} />
          <div><strong>Sign-in failed</strong><p>{authError}</p></div>
        </div>}
        <form className="admin-form" onSubmit={handleSignIn}>
          <div className="admin-field">
            <label htmlFor="admin-email">Email</label>
            <div className="admin-input-wrap">
              <input id="admin-email" type="email" value={email} onChange={e => setEmail(e.target.value)}
                autoComplete="email" required placeholder="you@example.com" />
            </div>
          </div>
          <div className="admin-field">
            <label htmlFor="admin-password">Password</label>
            <div className="admin-input-wrap">
              <input id="admin-password" type={showPassword ? 'text' : 'password'} value={password}
                onChange={e => setPassword(e.target.value)} autoComplete="current-password" required placeholder="••••••••" />
              <button type="button" className="icon-button admin-eye" aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword(v => !v)}>
                {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>
          <button type="submit" className="admin-primary-btn" disabled={signingIn}>
            {signingIn ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </section>}

      {!configurationError && !authState.loading && authState.user && !authState.isAdmin && <section className="panel admin-card admin-login-card">
        <div className="admin-card-head">
          <div>
            <span className="eyebrow">ACCESS LOCKED</span>
            <h1>Account not authorized</h1>
            <p>Signed in as <strong>{authState.user.email}</strong>, but this User UID is not in <code>ai_paper_trader_admins</code> yet.</p>
          </div>
          <Lock size={20} className="admin-head-icon" />
        </div>
        {authState.adminCheckError && <div className="notice error-notice" role="alert">
          <AlertTriangle size={16} />
          <div><strong>Database setup needed</strong><p>{authState.adminCheckError}</p></div>
        </div>}
        <div className="admin-uid-box">
          <span className="eyebrow">YOUR SUPABASE USER UID</span>
          <div className="admin-uid-row">
            <code>{authState.user.id}</code>
            <button type="button" className="subtle-button" onClick={() => handleCopyUid(authState.user.id)}>
              {copiedUid ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy</>}
            </button>
          </div>
          <p className="admin-field-hint">Run this once in Supabase SQL Editor after running the migration:</p>
          <pre className="admin-sql-snippet">{`insert into public.ai_paper_trader_admins (user_id)\nvalues ('${authState.user.id}');`}</pre>
        </div>
        <div className="admin-actions-row">
          <button type="button" className="admin-primary-btn" onClick={() => void verifyUser(authState.user)}>
            <RefreshCw size={14} /> Re-check access
          </button>
        </div>
      </section>}

      {!configurationError && !authState.loading && authState.user && authState.isAdmin && <>
        <div className="admin-page-head">
          <div>
            <span className="eyebrow">LIVE BOT CONFIGURATION</span>
            <h1>Strategy controls</h1>
            <p>Signed in as <strong>{authState.user.email}</strong> · Public dashboard stays read-only.</p>
          </div>
          <button type="button" className="subtle-button" onClick={loadTradingState} disabled={loadingData}>
            <RefreshCw size={14} className={loadingData ? 'spin' : ''} /> Refresh
          </button>
        </div>

        {dataError && <div className="notice error-notice" role="alert">
          <AlertTriangle size={16} />
          <div><strong>Could not load session</strong><p>{dataError}</p></div>
        </div>}

        {session && <section className="admin-status-strip">
          <div>
            <span className="eyebrow">ACTIVE SESSION</span>
            <strong>{session.name}</strong>
            <small>Started {dateTime(session.started_at)} UTC · {tf} scans · 1m exits · {currency}</small>
          </div>
          <div className="admin-status-pills">
            <span className={`admin-pill ${holdingAsset ? 'is-holding' : 'is-flat'}`}>
              <span /> {holdingAsset ? `Holding ${holdingAsset}` : `Flat in ${currency}`}
            </span>
            <span className="admin-pill">Start {fmtMoney(session.initial_cash_usdt)}</span>
          </div>
        </section>}

        {session && <form className="panel admin-card" onSubmit={handleSave}>
          <div className="admin-card-head">
            <div>
              <h2>Live session tweaks</h2>
              <p>Changes save straight to Supabase. Entry rules &amp; ATR floors apply on the next {tf} flat scan.</p>
            </div>
            <SlidersHorizontal size={18} className="admin-head-icon" />
          </div>

          <div className="admin-preset-bar">
            <span>Quick load:</span>
            <button type="button" className="admin-preset"
              onClick={() => { setForm(prev => ({ ...prev, ...TOKOCRYPTO_SWING_PRESET })); setSaveNotice(null); setSaveError(null); setConfirmFresh(false) }}>
              Tokocrypto BTC Swing (75%→70% · 50–75% · ATR floors 3/1.5/2.5%)
            </button>
          </div>

          {saveNotice && <div className="notice admin-success-notice" role="status">
            <CheckCircle2 size={16} />
            <div><strong>Settings updated</strong><p>{saveNotice}</p></div>
          </div>}
          {saveError && <div className="notice error-notice" role="alert">
            <AlertTriangle size={16} />
            <div><strong>Save failed</strong><p>{saveError}</p></div>
          </div>}

          <div className="admin-section">
            <span className="eyebrow">ENTRY SIGNAL (DYNAMIC OVER 12H GATE 70–80%)</span>
            <PercentField id="buy-confidence" label="Base buy confidence (at 12h = 70%)"
              value={form.probabilityThresholdPct}
              onChange={v => updateField('probabilityThresholdPct', v)}
              error={validation.errors.probabilityThresholdPct}
              hint="Relaxes down by 5% (e.g. 75% → 70%) as closed 12h gate climbs from 70% to 80%.">
              <div className="admin-presets" aria-label="Quick confidence presets">
                {CONFIDENCE_PRESETS.map(preset => (
                  <button key={preset} type="button"
                    className={`admin-preset ${form.probabilityThresholdPct === preset ? 'active' : ''}`}
                    onClick={() => updateField('probabilityThresholdPct', preset)}>
                    {preset}%
                  </button>
                ))}
              </div>
            </PercentField>
          </div>

          <div className="admin-section">
            <span className="eyebrow">POSITION SIZING (% OF AVAILABLE {currency})</span>
            <div className="admin-grid-2">
              <PercentField id="min-buy" label="Min buy size"
                value={form.minTradePct} onChange={v => updateField('minTradePct', v)}
                error={validation.errors.minTradePct} hint="At dynamic entry bar" />
              <PercentField id="max-buy" label="Max buy size"
                value={form.maxTradePct} onChange={v => updateField('maxTradePct', v)}
                error={validation.errors.maxTradePct} hint="At 100% confidence" />
            </div>
          </div>

          <div className="admin-section">
            <span className="eyebrow">{isIdr ? '4H ATR EXIT FLOORS (RAW PRICE %, LOCKED AT ENTRY)' : 'DETERMINISTIC EXITS (NET AFTER FEES)'}</span>
            <div className="admin-grid-2">
              <PercentField id="take-profit" label={isIdr ? 'TP arm floor (2× ATR)' : 'Take profit / arm'}
                value={form.takeProfitPct} onChange={v => updateField('takeProfitPct', v)}
                error={validation.errors.takeProfitPct} hint={isIdr ? 'Actual = max(floor, 2.0 × 4h ATR)' : 'Arms trailing (or exits if trail is 0%)'} />
              <PercentField id="stop-loss" label={isIdr ? 'Stop loss floor (1.5× ATR)' : 'Stop loss'}
                value={form.stopLossPct} onChange={v => updateField('stopLossPct', v)}
                error={validation.errors.stopLossPct} hint={isIdr ? 'Actual = max(floor, 1.5 × 4h ATR)' : 'Fixed net loss trigger (−%)'} />
            </div>
            <PercentField id="trailing-stop" label={isIdr ? 'Trailing floor (1× ATR)' : 'Trailing stop pullback'}
              value={form.trailingStopPct} onChange={v => updateField('trailingStopPct', v)}
              error={validation.errors.trailingStopPct}
              hint={isIdr ? '0% = fixed TP; otherwise actual = max(floor, 1.0 × 4h ATR) behind peak raw %.' : '0% = fixed TP; 1% = exit when net PnL drops 1% below peak after arming.'}>
              <div className="admin-presets" aria-label="Quick trailing stop presets">
                {[['0', '0% (Fixed)'], ['1', '1%'], ['1.5', '1.5%'], ['2', '2%']].map(([val, label]) => (
                  <button key={val} type="button"
                    className={`admin-preset ${form.trailingStopPct === val ? 'active' : ''}`}
                    onClick={() => updateField('trailingStopPct', val)}>
                    {label}
                  </button>
                ))}
              </div>
            </PercentField>
          </div>

          <div className="admin-section">
            <span className="eyebrow">{isIdr ? 'TOKOCRYPTO IDR TAKER FEES & TAX (SPREAD/SLIPPAGE LIVE)' : 'SIMULATED SPOT FEES'}</span>
            <div className="admin-grid-2">
              <PercentField id="buy-fee" label="Buy fee"
                value={form.buyFeePct} onChange={v => updateField('buyFeePct', v)}
                error={validation.errors.buyFeePct} hint={isIdr ? '0.2222% (0.20% + 0.0222% CFX, 0% tax)' : 'Default 0.1%'} />
              <PercentField id="sell-fee" label="Sell fee"
                value={form.sellFeePct} onChange={v => updateField('sellFeePct', v)}
                error={validation.errors.sellFeePct} hint={isIdr ? '0.4322% (0.20% + 0.21% PPh + 0.0222% CFX)' : 'Default 0.1%'} />
            </div>
          </div>

          <div className="admin-actions-row">
            <button type="button" className="subtle-button" disabled={!dirty || saving}
              onClick={() => { setForm(sessionToSettingsForm(session)); setSaveError(null); setSaveNotice(null) }}>
              <RotateCcw size={14} /> Reset
            </button>
            <button type="submit" className="admin-primary-btn" disabled={!dirty || !validation.ok || saving}>
              <Save size={15} /> {saving ? 'Saving…' : dirty ? 'Save changes' : 'Saved'}
            </button>
          </div>
        </form>}

        <section className="panel admin-card admin-danger-card">
          <div className="admin-card-head">
            <div>
              <span className="eyebrow">NEW EXPERIMENT</span>
              <h2>Start fresh session</h2>
              <p>Creates a brand-new paper balance using the strategy settings above. Your old session and trade history stay preserved in Supabase.</p>
            </div>
            <ShieldCheck size={18} className="admin-head-icon" />
          </div>

          {freshNotice && <div className="notice admin-success-notice" role="status">
            <CheckCircle2 size={16} />
            <div><strong>Fresh session started</strong><p>{freshNotice}</p></div>
          </div>}
          {freshError && <div className="notice error-notice" role="alert">
            <AlertTriangle size={16} />
            <div><strong>Could not start session</strong><p>{freshError}</p></div>
          </div>}

          <div className="admin-grid-2">
            <div className="admin-field">
              <label htmlFor="fresh-name">Session name</label>
              <div className={`admin-input-wrap ${freshValidation.errors.name ? 'has-error' : ''}`}>
                <input id="fresh-name" type="text" value={freshForm.name}
                  onChange={e => { setFreshForm(prev => ({ ...prev, name: e.target.value })); setConfirmFresh(false) }} />
              </div>
              {freshValidation.errors.name && <p className="admin-field-error">{freshValidation.errors.name}</p>}
            </div>
            <PercentField id="fresh-cash" label="Starting cash" suffix={currency}
              value={freshForm.initialCashUsdt}
              onChange={v => { setFreshForm(prev => ({ ...prev, initialCashUsdt: v })); setConfirmFresh(false) }}
              error={freshValidation.errors.initialCashUsdt}
              hint={`Timeframe locked to ${tf} (${currency}) to match GAS.`} />
          </div>

          {holdingAsset && <p className="admin-warning-inline">
            <AlertTriangle size={14} /> Bot is currently holding <strong>{holdingAsset}</strong> in the current session. Starting a fresh session switches GAS to 100% {currency} on the next {tf} boundary.
          </p>}

          {!confirmFresh ? (
            <div className="admin-actions-row">
              <button type="button" className="admin-danger-btn"
                disabled={!freshValidation.ok || creatingFresh}
                onClick={() => { setFreshError(null); setFreshNotice(null); setConfirmFresh(true) }}>
                Start fresh session…
              </button>
            </div>
          ) : (
            <div className="admin-confirm-box">
              <p>
                Create <strong>{freshValidation.payload?.name}</strong> with{' '}
                <strong>{fmtMoney(freshValidation.payload?.initial_cash_usdt)}</strong>,{' '}
                <strong>&ge;{form.probabilityThresholdPct}%</strong> base confidence,{' '}
                <strong>{form.minTradePct}–{form.maxTradePct}%</strong> buy size,{' '}
                <strong>+{form.takeProfitPct}%{Number(form.trailingStopPct) > 0 ? ` (trail ${form.trailingStopPct}%)` : ''} / −{form.stopLossPct}%</strong> {isIdr ? 'ATR floors' : 'exits'}?
              </p>
              <div className="admin-actions-row">
                <button type="button" className="subtle-button" disabled={creatingFresh}
                  onClick={() => setConfirmFresh(false)}>Cancel</button>
                <button type="button" className="admin-danger-btn is-solid" disabled={creatingFresh}
                  onClick={handleCreateFresh}>
                  {creatingFresh ? 'Creating…' : 'Confirm fresh session'}
                </button>
              </div>
            </div>
          )}
        </section>
      </>}
    </main>
  </div>
}
