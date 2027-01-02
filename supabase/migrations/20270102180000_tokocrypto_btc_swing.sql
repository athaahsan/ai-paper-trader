-- Run once in the Supabase SQL Editor (pause your GAS trigger briefly while running).
-- Migrates Trading Lab to support Tokocrypto IDR swing sessions alongside existing USDT history:
-- 1. Adds quote_currency ('USDT' | 'IDR') to ai_paper_trader_sessions (existing rows default to 'USDT').
-- 2. Relaxes minimum_trade_usdt (> 0) and timeframe ('5m' | '15m' | '1h') for IDR & swing sessions.
-- 3. Updates ai_paper_trader_runs symbol, fill, rotation, and HOLD probability checks for *_IDR pairs.
-- 4. Grants authenticated admins UPDATE/INSERT on quote_currency and minimum_trade_usdt.
-- 5. Starts a fresh 'Tokocrypto BTC Swing (IDR)' session (Rp 10,000,000, 15m, 0.2222% / 0.4322%,
--    50-75% sizing, 75% base confidence, 3% / 1.5% / 2.5% ATR floors).
-- Existing USDT sessions and trade history stay completely preserved.
begin;
set local lock_timeout = '5s';
lock table public.ai_paper_trader_sessions, public.ai_paper_trader_runs
  in access exclusive mode;

-- 1. Session currency, minimum trade, and timeframe support.
alter table public.ai_paper_trader_sessions
  add column if not exists quote_currency text not null default 'USDT';

alter table public.ai_paper_trader_sessions
  drop constraint if exists ai_paper_trader_sessions_quote_currency_check;
alter table public.ai_paper_trader_sessions
  add constraint ai_paper_trader_sessions_quote_currency_check
    check (quote_currency = any (array['USDT'::text, 'IDR'::text]));

alter table public.ai_paper_trader_sessions
  drop constraint if exists ai_paper_trader_sessions_minimum_trade_usdt_check;
alter table public.ai_paper_trader_sessions
  add constraint ai_paper_trader_sessions_minimum_trade_usdt_check
    check (minimum_trade_usdt > 0 and minimum_trade_usdt < 'Infinity'::numeric);

alter table public.ai_paper_trader_sessions
  drop constraint if exists ai_paper_trader_sessions_timeframe_check;
alter table public.ai_paper_trader_sessions
  add constraint ai_paper_trader_sessions_timeframe_check
    check (timeframe = any (array['5m'::text, '15m'::text, '1h'::text]));

grant update (quote_currency, minimum_trade_usdt)
  on public.ai_paper_trader_sessions to authenticated;
grant insert (quote_currency, minimum_trade_usdt)
  on public.ai_paper_trader_sessions to authenticated;

-- 2. Allow *_IDR pairs in ai_paper_trader_runs alongside existing *USDT pairs.
alter table public.ai_paper_trader_runs
  drop constraint if exists ai_paper_trader_runs_symbol_check;
alter table public.ai_paper_trader_runs
  add constraint ai_paper_trader_runs_symbol_check
    check (symbol like '_%USDT' or symbol like '_%_IDR');

alter table public.ai_paper_trader_runs
  drop constraint if exists ai_paper_trader_runs_check1;
alter table public.ai_paper_trader_runs
  add constraint ai_paper_trader_runs_check1 check (
    (
      action = 'HOLD'
      and trade_fraction is null
      and skip_reason is null
      and (
        buy_probability is null
        or GREATEST(buy_probability, sell_probability) <= 1
      )
    ) or (
      action = 'BUY'
      and selected_signal = 'BUY'
      and GREATEST(buy_probability, sell_probability) >= 0.50
      and trade_fraction is not null
      and skip_reason is null
    ) or (
      action = 'SELL'
      and trade_fraction is not null
      and skip_reason is null
      and (
        selected_signal is null
        or (
          selected_signal = 'SELL'
          and GREATEST(buy_probability, sell_probability) >= 0.50
        )
      )
    ) or (
      action = 'SKIP'
      and skip_reason is not null
      and GREATEST(buy_probability, sell_probability) >= 0.50
      and trade_fraction is not null
    ) or (
      action = 'ERROR'
      and skip_reason is null
    )
  );

alter table public.ai_paper_trader_runs
  drop constraint if exists ai_paper_trader_runs_fill_check;
alter table public.ai_paper_trader_runs
  add constraint ai_paper_trader_runs_fill_check check (
    (
      (
        action = any (array['BUY'::text, 'SELL'::text])
        and (selected_signal is null or selected_signal = action)
        and notional_usdt = trunc((fill_price * quantity_asset), 24)
        and (
          (
            action = 'BUY'
            and notional_usdt >= 5
            and fee_asset = left(symbol, -4)
            and fee_amount = trunc((quantity_asset * fee_rate), 24)
            and cash_after = (cash_before - notional_usdt)
            and asset_after = ((asset_before + quantity_asset) - fee_amount)
          )
          or (
            action = 'SELL'
            and notional_usdt > 0
            and fee_asset = (case when symbol like '%_IDR' then 'IDR'::text else 'USDT'::text end)
            and fee_amount = trunc((notional_usdt * fee_rate), 24)
            and cash_after = ((cash_before + notional_usdt) - fee_amount)
            and asset_after = (asset_before - quantity_asset)
          )
        )
      )
      or (
        action = any (array['HOLD'::text, 'SKIP'::text, 'ERROR'::text])
        and fill_price is null
        and quantity_asset is null
        and notional_usdt is null
        and fee_asset is null
        and fee_rate is null
        and fee_amount is null
        and cash_after = cash_before
        and asset_after = asset_before
      )
    ) is true
  );

alter table public.ai_paper_trader_runs
  drop constraint if exists ai_paper_trader_runs_rotation_check;
alter table public.ai_paper_trader_runs
  add constraint ai_paper_trader_runs_rotation_check check (
    (
      rotation is null
      or (
        (
          jsonb_typeof(rotation) = 'object'
          and (
            (rotation ->> 'from_symbol') like '_%USDT'
            or (rotation ->> 'from_symbol') like '_%_IDR'
          )
          and (rotation ->> 'from_symbol') <> symbol
          and asset_before = 0
          and ((rotation ->> 'cash_after'))::numeric = cash_before
          and ((rotation ->> 'cash_before'))::numeric >= 0
          and (
            (
              ((rotation ->> 'quantity'))::numeric = 0
              and ((rotation ->> 'cash_before'))::numeric = cash_before
              and not (
                rotation ?| array[
                  'fill_price'::text,
                  'notional_usdt'::text,
                  'fee_usdt'::text,
                  'fee_rate'::text,
                  'quote_observed_at'::text
                ]
              )
            )
            or (
              ((rotation ->> 'quantity'))::numeric > 0
              and ((rotation ->> 'fill_price'))::numeric > 0
              and (rotation ->> 'quote_observed_at') <> ''
              and ((rotation ->> 'notional_usdt'))::numeric > 0
              and ((rotation ->> 'notional_usdt'))::numeric = trunc(
                (((rotation ->> 'quantity'))::numeric * ((rotation ->> 'fill_price'))::numeric),
                24
              )
              and ((rotation ->> 'fee_rate'))::numeric >= 0
              and ((rotation ->> 'fee_rate'))::numeric < 0.1
              and ((rotation ->> 'fee_usdt'))::numeric = trunc(
                (((rotation ->> 'notional_usdt'))::numeric * ((rotation ->> 'fee_rate'))::numeric),
                24
              )
              and cash_before = (
                (((rotation ->> 'cash_before'))::numeric + ((rotation ->> 'notional_usdt'))::numeric)
                - ((rotation ->> 'fee_usdt'))::numeric
              )
            )
          )
        ) is true
      )
    )
  );

-- 3. Seed the new Tokocrypto BTC Swing (IDR) session if the latest session is not already IDR 15m.
insert into public.ai_paper_trader_sessions (
  name,
  timeframe,
  quote_currency,
  initial_cash_usdt,
  probability_threshold,
  min_trade_fraction,
  max_trade_fraction,
  minimum_trade_usdt,
  buy_fee_rate,
  sell_fee_rate,
  take_profit_percent,
  trailing_stop_percent,
  stop_loss_percent
)
select
  'Tokocrypto BTC Swing (IDR)',
  '15m',
  'IDR',
  10000000,
  0.75,
  0.50,
  0.75,
  20000,
  0.002222,
  0.004322,
  0.03,
  0.015,
  0.025
where not exists (
  select 1
  from (
    select quote_currency, timeframe
    from public.ai_paper_trader_sessions
    order by started_at desc, id desc
    limit 1
  ) latest
  where latest.quote_currency = 'IDR' and latest.timeframe = '15m'
);

notify pgrst, 'reload schema';
commit;

-- Verify the active session after running:
select id, name, started_at, timeframe, quote_currency, initial_cash_usdt,
       probability_threshold, min_trade_fraction, max_trade_fraction, minimum_trade_usdt,
       buy_fee_rate, sell_fee_rate, take_profit_percent, trailing_stop_percent, stop_loss_percent
from public.ai_paper_trader_sessions
order by started_at desc, id desc
limit 3;
