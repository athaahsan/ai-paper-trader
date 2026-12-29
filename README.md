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

GAS also stores two internal keys in Script Properties automatically—leave them alone:
- `COINGECKO_TOP100_V1` — cached CoinGecko top-100 market-cap list (refreshed hourly).
- `COINGECKO_RETRY_AT` — cooldown timestamp set if CoinGecko returns HTTP 429.

### 3. GAS Trigger (managed manually)

There is intentionally no trigger-management code in `Code.gs`. Configure it manually in **Apps Script → Triggers**:

- **Function:** `runPaperTrader`
- **Event source:** Time-driven
- **Type:** Minutes timer
- **Interval:** Every **5 minutes** (matches `CONFIG.TIMEFRAME = '5m'`)

---

## Operational cheat sheet (for future you)

### Updating GAS code
1. Edit [gas/Code.gs](gas/Code.gs) here and run `node --test`.
2. Copy the entire file into Google Apps Script and **Save**.
3. Run `runPaperTrader` once manually to verify logs before relying on the timer.

### Changing the ranking window or switch threshold
Edit `CONFIG.RANK_WINDOW` (Binance rolling window: `1m`–`59m`, `1h`–`23h`, `1d`–`7d`; currently `'8h'`) or `CONFIG.SWITCH_LEAD_THRESHOLD` (relative lead required to switch pairs; currently `0.05` = `5%`) in [gas/Code.gs](gas/Code.gs), paste into Apps Script, and save. The dashboard reads the saved `top_gainers_window` and `switch_lead_threshold` automatically while older runs keep their recorded labels.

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
    min_trade_fraction, max_trade_fraction, minimum_trade_usdt, fee_rate
  ) values (
    'Gemini paper trading', '5m', 1000, 0.67, 0.05, 0.10, 5, 0.001
  );
  ```
- **Wipe runs on the current session:** Pause the GAS trigger, delete rows from `ai_paper_trader_runs`, then re-enable the trigger.

### Quota & rate-limit notes
- **GAS consumer limits:** 90 min/day total trigger runtime and 20,000 URL Fetch calls/day. At ~6 seconds per run, a 5-minute trigger uses ~29 min/day (safe); a 1-minute trigger would exceed the 90-minute daily limit.
- **CoinGecko Demo plan:** 10,000 calls/month. Caching the top-100 list for 1 hour caps usage at ~744 calls/month regardless of trigger frequency.
- **Duplicate-candle guard:** If two triggers jitter into the same candle window (or you run manually right before a trigger), GAS skips the candle download, Gemini call, and trading until the next candle opens.

---

## Trading mechanism

### Pair selection & rotation
- GAS caches [CoinGecko's top 100 by market cap](https://docs.coingecko.com/demo/reference/coins-markets) for 1 hour (including stablecoins).
- Each run matches uppercase symbols to active Binance Spot USDT pairs (`data-api.binance.vision`) and ranks matches by Binance's rolling percentage change over `CONFIG.RANK_WINDOW` (`8h` via `/api/v3/ticker`). No lower-ranked coins fill missing pairs, and if CoinGecko or Binance ranking data is incomplete, execution stops before trading.
- The bot starts with the **#1** gainer and **keeps that pair** (even with zero holdings) until `#1` pulls ahead by at least `CONFIG.SWITCH_LEAD_THRESHOLD` (`5%`) in relative gain: `(1 + leader_gain) / (1 + active_gain) - 1 >= 0.05`, or until the active pair leaves CoinGecko's top 100.
- When that switch threshold triggers, GAS sells the entire remaining position at the current bid (bypassing confidence threshold, sizing, and order minimums), deducts the 0.1% fee, and evaluates the new #1 leader in the same atomic run.
- The `rotation` JSONB field records the previous pair and any forced exit. The row's ordinary `cash_before`/`asset_before` and decision apply to the new pair *after* that exit. A switch with zero holdings creates no exit trade; a forced exit plus a new buy counts as two trades in one run.

### Decision & execution rules
- GAS fetches up to 1,000 candles (minimum 300 required) on `CONFIG.TIMEFRAME`, including the currently forming candle, and computes EMA (20/50/100), RSI (14), MACD histogram (12/26/9), Bollinger Bands (20, 2), and ADX/+DI/−DI (14).
- Only technical indicators are sent to Gemini; `top_gainers`, `top_gainers_window`, `switch_lead_threshold`, `leader_relative_lead`, `active_pair_rank`, and candle timing metadata (`snapshot_at`, `candle_open_at`, `last_candle_is_closed`) are stored alongside them in `indicators` for the dashboard.
- Signals below `probability_threshold` (67%) result in `HOLD`. Qualifying signals scale linearly from `min_trade_fraction` (5%) to `max_trade_fraction` (10%), check Binance lot/notional filters and `minimum_trade_usdt` ($5), and fill at a fresh post-inference ask (BUY) or bid (SELL) with a 0.1% fee.

---

## Supabase contract

- Tables: `public.ai_paper_trader_sessions` and `public.ai_paper_trader_runs` (see [supabase/schema.sql](supabase/schema.sql)).
- [supabase/migrations/20261229121849_dynamic_trading.sql](supabase/migrations/20261229121849_dynamic_trading.sql) is the historical one-time migration from the original BTC-only schema; it has already been applied and refuses to run on non-empty tables.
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
