# Trading Lab

A public, read-only Binance Spot paper-trading dashboard built with React and Vite. Google Apps Script (GAS) selects the active pair, queries Gemini via OpenRouter, and writes decisions to Supabase; this frontend only reads Supabase and public Binance market data.

## Architecture at a glance

| Component | Location | Role |
|---|---|---|
| **Trading bot** | [gas/Code.gs](gas/Code.gs) | Standalone Google Apps Script run on a manual timer. Picks the pair, calculates indicators, calls OpenRouter, and writes runs to Supabase. |
| **Database** | [supabase/schema.sql](supabase/schema.sql) | Stores `ai_paper_trader_sessions` (settings) and `ai_paper_trader_runs` (decisions + balances). |
| **Dashboard** | `src/` | Read-only React app (deployed on Netlify). Subscribes to Supabase Realtime and fetches public Binance tickers and candles. |

> **Important:** `gas/Code.gs` and `supabase/schema.sql` are reference copies in this repo. Editing them here does **not** automatically update live Google Apps Script or Supabase—sync changes manually and keep the repo copies updated.

---

## Setup & credentials

### 1. Frontend (`.env` locally and Netlify Environment Variables)

Copy `.env.example` to `.env` for local development (`.env` is gitignored):

```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_PUBLISHABLE_KEY=your-publishable-or-anon-key
```

- Use a publishable key (`sb_publishable_...`) or legacy **anon** key. Secret/service-role keys are rejected by the Vite build (`vite.config.js`) and must never be used in the frontend.
- `vite.config.js` disables automatic `VITE_*` exposure so only these two public values are bundled.
- Restart `npm run dev` (or trigger a new Netlify build) after changing environment variables.

```sh
npm install
npm run dev
```

For **Netlify**, add the same two environment variables in Site Configuration and deploy. `netlify.toml` handles `npm run build` and publishes `dist`. No Netlify functions are required.

### 2. Google Apps Script (Project Settings → Script Properties)

Paste [gas/Code.gs](gas/Code.gs) into a standalone Google Apps Script project (V8 runtime) and add these four **Script Properties**:

| Script Property | Purpose |
|---|---|
| `SUPABASE_URL` | Your Supabase HTTPS project URL (`https://<project>.supabase.co`). |
| `SUPABASE_SECRET_KEY` | Supabase secret / service-role key for inserting rows into `ai_paper_trader_runs`. |
| `OPENROUTER_API_KEY` | OpenRouter API key for the Decisions endpoint (`CONFIG.MODEL`). |
| `COINGECKO_DEMO_API_KEY` | Free Demo API key from the [CoinGecko Developer Dashboard](https://www.coingecko.com/en/developers/dashboard) to avoid shared-IP HTTP 429 rate limits in GAS. |

GAS also stores four internal keys in Script Properties automatically—leave them alone:
- `COINGECKO_TOP100_V3` — cached CoinGecko top-100 market-cap list excluding `CONFIG.EXCLUDED_CATEGORIES` (refreshed hourly).
- `COINGECKO_RETRY_AT` — cooldown timestamp set if CoinGecko returns HTTP 429.
- `FLAT_SKIP_UNTIL` — cached next `5m` boundary timestamp while flat so the 1-minute trigger returns locally with zero API calls on in-between minutes.
- `HOLDING_STATE` — cached open-position snapshot until the current `5m` boundary so mid-`5m` `1m` TP/SL checks call only Binance `bookTicker` (zero Supabase calls on quiet `HOLD`s; any TP/SL hit always re-verifies live Supabase before selling).

### 3. GAS Trigger (managed manually)

There is intentionally no trigger-management code in `Code.gs`. Configure it manually in **Apps Script → Triggers**:

- **Function:** `runPaperTrader`
- **Event source:** Time-driven
- **Type:** Minutes timer
- **Interval:** Every **1 minute** (`5m` entry evaluation while flat, `1m` TP/SL checks while holding)

---

## Operational cheat sheet (for future you)

### Updating GAS code
1. Edit [gas/Code.gs](gas/Code.gs) here and run `node --test`.
2. Copy the entire file into Google Apps Script and **Save**.
3. Run `runPaperTrader` once manually to verify logs before relying on the timer.

### Changing TP/SL targets, buy sizing, or fee rates
`take_profit_percent`, `stop_loss_percent`, `min_trade_fraction`, `max_trade_fraction`, `buy_fee_rate`, and `sell_fee_rate` all live on `ai_paper_trader_sessions` in Supabase. Both GAS and the dashboard read them automatically—no GAS re-paste or frontend redeploy needed.

### Changing the ranking window
Edit `CONFIG.RANK_WINDOW` (Binance rolling window: `1m`–`59m`, `1h`–`23h`, `1d`–`7d`; currently `'8h'`) in [gas/Code.gs](gas/Code.gs), paste into Apps Script, and save. The dashboard reads the saved `top_gainers_window` automatically while older runs keep their recorded labels.

### Changing the model
Edit `CONFIG.MODEL` in [gas/Code.gs](gas/Code.gs) (not in Supabase), paste into Apps Script, and save. Each run records the exact `model_id` returned by OpenRouter.

### Changing the timeframe (`5m` ↔ `15m`)
`Code.gs` refuses to run if `CONFIG.TIMEFRAME` differs from the latest Supabase session. Update all three together:
1. Update the latest session in Supabase (schema allows `'5m'` and `'15m'`):
   ```sql
   update public.ai_paper_trader_sessions
   set timeframe = '5m'
   where id = (
     select id from public.ai_paper_trader_sessions
     order by started_at desc, id desc
     limit 1
   );
   ```
2. Update `CONFIG.TIMEFRAME` in `gas/Code.gs` and paste into Apps Script.
3. Match your manual Apps Script trigger interval.

The dashboard reads `session.timeframe` automatically and resets the Market Chart's default interval when it changes.

### Resetting or starting a fresh session
- **Start a brand-new session (keeps old history):** Insert a new row into `ai_paper_trader_sessions`—both GAS and the dashboard automatically follow the latest row (`order by started_at desc, id desc`):
  ```sql
  insert into public.ai_paper_trader_sessions (
    name, timeframe, initial_cash_usdt, probability_threshold,
    min_trade_fraction, max_trade_fraction, minimum_trade_usdt,
    fee_rate, buy_fee_rate, sell_fee_rate,
    take_profit_percent, stop_loss_percent
  ) values (
    'Gemini paper trading', '5m', 1000, 0.67,
    0.25, 0.50, 5,
    0.001, 0.001, 0.001,
    0.02, 0.02
  );
  ```
- **Wipe runs on the current session:** Pause the GAS trigger, delete rows from `ai_paper_trader_runs`, then re-enable the trigger.

### Quota & rate-limit notes
- **GAS consumer limits:** 90 min/day total trigger runtime and 20,000 URL Fetch calls/day. With the 1-minute trigger, `FLAT_SKIP_UNTIL` skips in-between flat minutes locally (~43 min/day, ~2,950 fetches) and `HOLDING_STATE` skips Supabase on quiet mid-`5m` holding checks (~40 min/day, ~3,450 fetches)—both comfortably under limits.
- **CoinGecko Demo plan:** 10,000 calls/month. Caching the top-100 list and `CONFIG.EXCLUDED_CATEGORIES` (`stablecoins`, `tokenized-commodities`) together for 1 hour caps usage at ~2,232 calls/month (and less while holding, since holding runs skip CoinGecko).
- **Duplicate-candle guard:** Flat entries run at most once per `5m` candle (`FLAT_SKIP_UNTIL` + Supabase `candle_close_at` check). Mid-`5m` holding checks stay silent on `HOLD` and write immediately on `TP`/`SL` using a `+1ms` `candle_close_at` offset.

---

## Trading mechanism

### 1. Pair selection when flat (100% USDT)
- GAS caches [CoinGecko's top 100 by market cap](https://docs.coingecko.com/demo/reference/coins-markets) for 1 hour and excludes fiat stablecoins (`stablecoins`) and gold/commodity tokens (`tokenized-commodities`) via `CONFIG.EXCLUDED_CATEGORIES`.
- Each flat run matches uppercase symbols to active Binance Spot USDT pairs (`data-api.binance.vision`), ranks matches by Binance's rolling percentage change over `CONFIG.RANK_WINDOW` (`8h` via `/api/v3/ticker`), and selects the **#1** gainer.
- If the #1 pair changed since the previous flat run, `rotation` records the zero-quantity pair switch without a sale.

### 2. Entry decision (Gemini)
- GAS fetches up to 1,000 candles (minimum 300 required) on `CONFIG.TIMEFRAME` (`5m`), including the currently forming candle, and computes EMA (20/50/100), RSI (14), MACD histogram (12/26/9), Bollinger Bands (20, 2), and ADX/+DI/−DI (14).
- Only technical indicators are sent to Gemini; ranking and timing metadata stay separate in `indicators` for the dashboard.
- Signals below `probability_threshold` (67%) result in `HOLD`. A `SELL` signal while flat logs `SKIP` (`no_asset`).
- A qualifying `BUY` scales linearly from `min_trade_fraction` (`25%`) to `max_trade_fraction` (`50%`) of available cash, checks Binance lot/notional filters and `minimum_trade_usdt` ($5), fills at a fresh post-inference ask, and deducts `buy_fee_rate` (`0.1%`) in the base asset.

### 3. Position lock & deterministic exit
- While holding (`asset > 0`), pair rotation, CoinGecko ranking, extra buys, and Gemini inference are disabled.
- Every `1m`, GAS checks a fresh Binance bid price against the opening `BUY` run's USDT cost (`notional_usdt`), calculating exact **net PnL** after both `buy_fee_rate` (already deducted from held asset) and `sell_fee_rate` (`0.1%`).
- When net PnL reaches `+take_profit_percent` (`+2%`) or `−stop_loss_percent` (`−2%`), GAS sells **100%** of the exact held asset immediately at the fresh bid with zero leftover dust and unlocks the portfolio at the next `5m` candle. Otherwise, mid-`5m` checks stay quiet and `5m` boundaries record a `HOLD` snapshot with live net PnL metadata.

---

## Supabase contract

- Tables: `public.ai_paper_trader_sessions` and `public.ai_paper_trader_runs` (see [supabase/schema.sql](supabase/schema.sql)).
- Migrations in `supabase/migrations/`:
  - [20261229121849_dynamic_trading.sql](supabase/migrations/20261229121849_dynamic_trading.sql) — historical BTC-to-dynamic-pair migration.
  - [20261230070000_deterministic_exits.sql](supabase/migrations/20261230070000_deterministic_exits.sql) — adds `buy_fee_rate`, `sell_fee_rate`, `take_profit_percent`, `stop_loss_percent`, widens sizing/exit rules, and starts a fresh 1,000 USDT session.
- The public `anon` role needs `SELECT` only (via grants and RLS)—never `INSERT`, `UPDATE`, or `DELETE`.
- Enable both tables in the `supabase_realtime` publication for live updates. The frontend also polls every 30 seconds and refreshes on tab visibility/online events.

---

## Dashboard details

### Market chart
- Follows the latest active pair and defaults to `session.timeframe` (`5m`). Pin any previously traded pair to inspect it after a switch, or choose **Follow active** to resume. Changing the chart timeframe only changes the display.
- Binance supplies up to 1,000 candles, refreshing the latest 3 candles every 10 seconds while visible. Older events load a historical window; **Latest** returns to live candles.
- Candlesticks and volume start enabled; toggle EMA 20/50/100, Bollinger Bands (20, 2), RSI (14), MACD (12, 26, 9), and ADX/DI (14). Chart indicators follow the displayed candles, while **Activity** preserves the exact forming-candle snapshot seen by Gemini.
- Trade markers plot at quote timestamps (forced exits on the previous pair, decisions on the new pair). Hold and Skip markers are optional; **Jump to event** focuses any recorded run.

### Valuation & history
- **Portfolio value:** `cash_after + asset_after × latest available price` for the active pair, denominated in **USDT**.
- **P&L:** Relative to `initial_cash_usdt`, net of recorded trading fees.
- **Cumulative trading fees:** Sums `fee_equivalent_usdt` (forced exit fees + normal trade fees) across the entire session.
- **OpenRouter costs:** Sums `openrouter_cost_usd` separately in **USD** (retaining up to 12 decimal places); missing costs are labelled rather than treated as free.
- **History & exports:** Supports 6H, 24H, and 7D windows by `recorded_at`, paginating in 500-row batches up to 5,000 rows. CSV exports include decision, quote, snapshot, candle start/end timestamps, completion flag, and both sides of any pair rotation.
- **Stale status:** A run older than two candle intervals is labelled as awaiting an update (10 minutes for `5m`, 30 minutes for `15m`).

---

## Verification checks

```sh
node --test
npm run lint
npm run build
```
