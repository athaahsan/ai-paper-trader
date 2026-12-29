-- Run once in the Supabase SQL Editor on the two EMPTY original BTC tables.
-- Keep the GAS trigger off. No tables, policies, grants or indexes are recreated.
begin;
set local lock_timeout = '5s';
lock table public.ai_paper_trader_sessions, public.ai_paper_trader_runs
  in access exclusive mode;

do $guard$
begin
  if exists (select 1 from public.ai_paper_trader_sessions)
     or exists (select 1 from public.ai_paper_trader_runs) then
    raise exception 'Migration stopped. Expected two empty tables. Check the existing rows before proceeding.';
  end if;
end
$guard$;

-- Sessions start entirely in cash. The active pair belongs to the latest run.
alter table public.ai_paper_trader_sessions
  alter column name set default 'Gemini paper trading',
  drop column initial_equity_usdt,
  drop column initial_mark_price,
  drop column initial_btc,
  drop column symbol;

-- Renaming preserves the original numeric types and the equity calculation.
alter table public.ai_paper_trader_runs rename column btc_before to asset_before;
alter table public.ai_paper_trader_runs rename column btc_after to asset_after;
alter table public.ai_paper_trader_runs rename column quantity_btc to quantity_asset;
alter table public.ai_paper_trader_runs
  rename constraint ai_paper_trader_runs_btc_before_check to ai_paper_trader_runs_asset_before_check;
alter table public.ai_paper_trader_runs
  rename constraint ai_paper_trader_runs_btc_after_check to ai_paper_trader_runs_asset_after_check;
alter table public.ai_paper_trader_runs
  rename constraint ai_paper_trader_runs_quantity_btc_check to ai_paper_trader_runs_quantity_asset_check;

alter table public.ai_paper_trader_runs
  add column symbol text not null check (symbol like '_%USDT'),
  add column rotation jsonb,
  drop constraint ai_paper_trader_runs_fee_asset_check,
  drop constraint ai_paper_trader_runs_check2,
  drop column fee_equivalent_usdt;

-- The forced exit happens first. cash_before and asset_before then describe
-- the starting balances for the decision on symbol. GAS truncates at 24 places.
alter table public.ai_paper_trader_runs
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
          and (rotation->>'fee_rate')::numeric = 0.001
          and (rotation->>'fee_usdt')::numeric = trunc(
            (rotation->>'notional_usdt')::numeric * (rotation->>'fee_rate')::numeric, 24)
          and cash_before = (rotation->>'cash_before')::numeric
                          + (rotation->>'notional_usdt')::numeric
                          - (rotation->>'fee_usdt')::numeric
        )
      )
    ) is true
  ),
  add constraint ai_paper_trader_runs_fill_check check ((
    (
      action in ('BUY', 'SELL')
      and selected_signal = action
      and notional_usdt = trunc(fill_price * quantity_asset, 24)
      and notional_usdt >= 5
      and (
        (
          action = 'BUY'
          and fee_asset = left(symbol, -4)
          and fee_amount = trunc(quantity_asset * fee_rate, 24)
          and cash_after = cash_before - notional_usdt
          and asset_after = asset_before + quantity_asset - fee_amount
        ) or (
          action = 'SELL'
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
  -- Total trading fees for this candle, including an exit even if inference fails.
  add column fee_equivalent_usdt numeric generated always as (
    coalesce((rotation->>'fee_usdt')::numeric, 0) +
    case action
      when 'BUY' then fee_amount * fill_price
      when 'SELL' then fee_amount
      else 0
    end
  ) stored;

insert into public.ai_paper_trader_sessions (
  name, timeframe, initial_cash_usdt, probability_threshold,
  min_trade_fraction, max_trade_fraction, minimum_trade_usdt, fee_rate
) values (
  'Gemini paper trading', '15m', 1000, 0.67, 0.05, 0.10, 5, 0.001
);

notify pgrst, 'reload schema';
commit;

-- Expected result: one session, 15m, 1000 USDT, zero runs.
select name, timeframe, initial_cash_usdt,
       (select count(*) from public.ai_paper_trader_runs) as runs
from public.ai_paper_trader_sessions;
