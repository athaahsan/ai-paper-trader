-- Run once in the Supabase SQL Editor (pause your GAS trigger while running).
-- Adds separate buy/sell fees, adjustable net PnL TP/SL targets, widened sizing
-- constraints, deterministic exit support, and starts a fresh 1,000 USDT session.
-- Backwards-compatible with existing rows.
begin;
set local lock_timeout = '5s';
lock table public.ai_paper_trader_sessions, public.ai_paper_trader_runs
  in access exclusive mode;

-- 1. Sessions: separate buy/sell fee rates, adjustable TP/SL targets, wider buy sizing.
alter table public.ai_paper_trader_sessions
  drop constraint if exists ai_paper_trader_sessions_min_trade_fraction_check,
  drop constraint if exists ai_paper_trader_sessions_max_trade_fraction_check,
  drop constraint if exists ai_paper_trader_sessions_fee_rate_check,
  drop constraint if exists ai_paper_trader_sessions_trade_fraction_range_check,
  drop constraint if exists ai_paper_trader_sessions_buy_fee_rate_check,
  drop constraint if exists ai_paper_trader_sessions_sell_fee_rate_check,
  drop constraint if exists ai_paper_trader_sessions_take_profit_percent_check,
  drop constraint if exists ai_paper_trader_sessions_stop_loss_percent_check;

alter table public.ai_paper_trader_sessions
  add column if not exists buy_fee_rate numeric not null default 0.001,
  add column if not exists sell_fee_rate numeric not null default 0.001,
  add column if not exists take_profit_percent numeric not null default 0.02,
  add column if not exists stop_loss_percent numeric not null default 0.02,
  alter column timeframe set default '5m',
  alter column min_trade_fraction set default 0.25,
  alter column max_trade_fraction set default 0.50;

alter table public.ai_paper_trader_sessions
  add constraint ai_paper_trader_sessions_min_trade_fraction_check
    check (min_trade_fraction > 0 and min_trade_fraction <= 1),
  add constraint ai_paper_trader_sessions_max_trade_fraction_check
    check (max_trade_fraction > 0 and max_trade_fraction <= 1),
  add constraint ai_paper_trader_sessions_trade_fraction_range_check
    check (min_trade_fraction <= max_trade_fraction),
  add constraint ai_paper_trader_sessions_fee_rate_check
    check (fee_rate >= 0 and fee_rate < 0.1),
  add constraint ai_paper_trader_sessions_buy_fee_rate_check
    check (buy_fee_rate >= 0 and buy_fee_rate < 0.1),
  add constraint ai_paper_trader_sessions_sell_fee_rate_check
    check (sell_fee_rate >= 0 and sell_fee_rate < 0.1),
  add constraint ai_paper_trader_sessions_take_profit_percent_check
    check (take_profit_percent > 0 and take_profit_percent <= 1),
  add constraint ai_paper_trader_sessions_stop_loss_percent_check
    check (stop_loss_percent > 0 and stop_loss_percent <= 1);

-- 2. Runs: allow wider sizing (up to 100% sell), custom fee rates, and rule-based holding/exits.
alter table public.ai_paper_trader_runs
  drop constraint if exists ai_paper_trader_runs_trade_fraction_check,
  drop constraint if exists ai_paper_trader_runs_fee_rate_check,
  drop constraint if exists ai_paper_trader_runs_check,
  drop constraint if exists ai_paper_trader_runs_check1,
  drop constraint if exists ai_paper_trader_runs_fill_check,
  drop constraint if exists ai_paper_trader_runs_rotation_check;

alter table public.ai_paper_trader_runs
  add constraint ai_paper_trader_runs_trade_fraction_check
    check (trade_fraction > 0 and trade_fraction <= 1),
  add constraint ai_paper_trader_runs_fee_rate_check
    check (fee_rate >= 0 and fee_rate < 0.1),
  add constraint ai_paper_trader_runs_check check (
    (
      action = 'ERROR'
      and error_code is not null
      and buy_probability is null
      and sell_probability is null
      and selected_signal is null
      and trade_fraction is null
      and market is null
      and mark_price is null
      and quote_observed_at is null
    ) or (
      action <> 'ERROR'
      and error_code is null
      and market is not null
      and mark_price is not null
      and quote_observed_at is not null
      and (
        (
          buy_probability is not null
          and sell_probability is not null
          and abs((buy_probability + sell_probability) - 1) <= 0.000001
          and selected_signal = case
            when buy_probability >= sell_probability then 'BUY'
            else 'SELL'
          end
        ) or (
          action in ('HOLD', 'SELL')
          and buy_probability is null
          and sell_probability is null
          and selected_signal is null
        )
      )
    )
  ),
  add constraint ai_paper_trader_runs_check1 check (
    (
      action = 'HOLD'
      and trade_fraction is null
      and skip_reason is null
      and (
        buy_probability is null
        or GREATEST(buy_probability, sell_probability) < 0.67
      )
    ) or (
      action = 'BUY'
      and selected_signal = 'BUY'
      and GREATEST(buy_probability, sell_probability) >= 0.67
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
          and GREATEST(buy_probability, sell_probability) >= 0.67
        )
      )
    ) or (
      action = 'SKIP'
      and skip_reason is not null
      and GREATEST(buy_probability, sell_probability) >= 0.67
      and trade_fraction is not null
    ) or (
      action = 'ERROR'
      and skip_reason is null
    )
  ),
  add constraint ai_paper_trader_runs_fill_check check ((
    (
      action in ('BUY', 'SELL')
      and (selected_signal is null or selected_signal = action)
      and notional_usdt = trunc(fill_price * quantity_asset, 24)
      and (
        (
          action = 'BUY'
          and notional_usdt >= 5
          and fee_asset = left(symbol, -4)
          and fee_amount = trunc(quantity_asset * fee_rate, 24)
          and cash_after = cash_before - notional_usdt
          and asset_after = asset_before + quantity_asset - fee_amount
        ) or (
          action = 'SELL'
          and notional_usdt > 0
          and fee_asset = 'USDT'
          and fee_amount = trunc(notional_usdt * fee_rate, 24)
          and cash_after = cash_before + notional_usdt - fee_amount
          and asset_after = asset_before - quantity_asset
        )
      )
    ) or (
      action in ('HOLD', 'SKIP', 'ERROR')
      and fill_price is null and quantity_asset is null and notional_usdt is null
      and fee_asset is null and fee_rate is null and fee_amount is null
      and cash_after = cash_before and asset_after = asset_before
    )
  ) is true),
  add constraint ai_paper_trader_runs_rotation_check check (
    rotation is null or (
      jsonb_typeof(rotation) = 'object'
      and rotation->>'from_symbol' like '_%USDT'
      and rotation->>'from_symbol' <> symbol
      and asset_before = 0
      and (rotation->>'cash_after')::numeric = cash_before
      and (rotation->>'cash_before')::numeric >= 0
      and (
        (
          (rotation->>'quantity')::numeric = 0
          and (rotation->>'cash_before')::numeric = cash_before
          and not (rotation ?| array['fill_price','notional_usdt','fee_usdt','fee_rate','quote_observed_at'])
        ) or (
          (rotation->>'quantity')::numeric > 0
          and (rotation->>'fill_price')::numeric > 0
          and (rotation->>'quote_observed_at') <> ''
          and (rotation->>'notional_usdt')::numeric > 0
          and (rotation->>'notional_usdt')::numeric = trunc(
            (rotation->>'quantity')::numeric * (rotation->>'fill_price')::numeric, 24)
          and (rotation->>'fee_rate')::numeric >= 0
          and (rotation->>'fee_rate')::numeric < 0.1
          and (rotation->>'fee_usdt')::numeric = trunc(
            (rotation->>'notional_usdt')::numeric * (rotation->>'fee_rate')::numeric, 24)
          and cash_before = (rotation->>'cash_before')::numeric
                          + (rotation->>'notional_usdt')::numeric
                          - (rotation->>'fee_usdt')::numeric
        )
      )
    ) is true
  );

-- 3. Start a fresh 1,000 USDT session with the new mechanism defaults.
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

notify pgrst, 'reload schema';
commit;

-- Expected result: newest session on 5m, 1000 USDT, 25%-50% buy, 0.1%/0.1% fees, +2%/-2% net TP/SL.
select id, name, timeframe, initial_cash_usdt,
       min_trade_fraction, max_trade_fraction,
       buy_fee_rate, sell_fee_rate,
       take_profit_percent, stop_loss_percent
from public.ai_paper_trader_sessions
order by started_at desc, id desc
limit 1;
