-- Current table definitions for reference. See supabase/migrations/ for applied migrations.

-- 1. Session settings
create table public.ai_paper_trader_sessions (
  id uuid not null default gen_random_uuid (),
  name text not null default 'Gemini paper trading'::text,
  started_at timestamp with time zone not null default now(),
  timeframe text not null default '15m'::text,
  quote_currency text not null default 'USDT'::text,
  initial_cash_usdt numeric not null default 10000000,
  probability_threshold numeric not null default 0.75,
  min_trade_fraction numeric not null default 0.50,
  max_trade_fraction numeric not null default 0.75,
  minimum_trade_usdt numeric not null default 20000,
  buy_fee_rate numeric not null default 0.002222,
  sell_fee_rate numeric not null default 0.004322,
  take_profit_percent numeric not null default 0.03,
  trailing_stop_percent numeric not null default 0.015,
  stop_loss_percent numeric not null default 0.025,
  constraint ai_paper_trader_sessions_pkey primary key (id),
  constraint ai_paper_trader_sessions_initial_cash_usdt_check check (
    (
      (initial_cash_usdt >= (0)::numeric)
      and (initial_cash_usdt < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_min_trade_fraction_check check (
    (
      (min_trade_fraction > (0)::numeric)
      and (min_trade_fraction <= (1)::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_max_trade_fraction_check check (
    (
      (max_trade_fraction > (0)::numeric)
      and (max_trade_fraction <= (1)::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_trade_fraction_range_check check (
    (min_trade_fraction <= max_trade_fraction)
  ),
  constraint ai_paper_trader_sessions_minimum_trade_usdt_check check (
    (
      (minimum_trade_usdt > (0)::numeric)
      and (minimum_trade_usdt < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_quote_currency_check check (
    (quote_currency = any (array['USDT'::text, 'IDR'::text]))
  ),
  constraint ai_paper_trader_sessions_name_check check (
    (
      length(
        TRIM(
          both
          from
            name
        )
      ) > 0
    )
  ),
  constraint ai_paper_trader_sessions_probability_threshold_check check (
    (
      (probability_threshold >= 0.50)
      and (probability_threshold < (1)::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_buy_fee_rate_check check (
    (
      (buy_fee_rate >= (0)::numeric)
      and (buy_fee_rate < 0.1)
    )
  ),
  constraint ai_paper_trader_sessions_sell_fee_rate_check check (
    (
      (sell_fee_rate >= (0)::numeric)
      and (sell_fee_rate < 0.1)
    )
  ),
  constraint ai_paper_trader_sessions_take_profit_percent_check check (
    (
      (take_profit_percent > (0)::numeric)
      and (take_profit_percent <= (1)::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_trailing_stop_percent_check check (
    (
      (trailing_stop_percent >= (0)::numeric)
      and (trailing_stop_percent < (1)::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_stop_loss_percent_check check (
    (
      (stop_loss_percent > (0)::numeric)
      and (stop_loss_percent <= (1)::numeric)
    )
  ),
  constraint ai_paper_trader_sessions_timeframe_check check (
    (timeframe = any (array['5m'::text, '15m'::text, '1h'::text]))
  )
) TABLESPACE pg_default;

create index IF not exists ai_paper_trader_sessions_latest on public.ai_paper_trader_sessions using btree (started_at desc, id desc) TABLESPACE pg_default;

-- 2. Run history and portfolio state
create table public.ai_paper_trader_runs (
  id uuid not null default gen_random_uuid (),
  session_id uuid not null,
  candle_close_at timestamp with time zone not null,
  recorded_at timestamp with time zone not null default now(),
  indicators jsonb not null default '{}'::jsonb,
  buy_probability numeric null,
  sell_probability numeric null,
  selected_signal text null,
  action text not null,
  trade_fraction numeric null,
  skip_reason text null,
  error_code text null,
  market jsonb null,
  mark_price numeric null,
  quote_observed_at timestamp with time zone null,
  fill_price numeric null,
  quantity_asset numeric null,
  notional_usdt numeric null,
  fee_asset text null,
  fee_rate numeric null,
  fee_amount numeric null,
  cash_before numeric not null,
  asset_before numeric not null,
  cash_after numeric not null,
  asset_after numeric not null,
  equity_usdt numeric GENERATED ALWAYS as ((cash_after + (asset_after * mark_price))) STORED null,
  model_id text not null,
  openrouter_cost_usd numeric null,
  symbol text not null,
  rotation jsonb null,
  fee_equivalent_usdt numeric GENERATED ALWAYS as (
    (
      COALESCE(
        ((rotation ->> 'fee_usdt'::text))::numeric,
        (0)::numeric
      ) + case action
        when 'BUY'::text then (fee_amount * fill_price)
        when 'SELL'::text then fee_amount
        else (0)::numeric
      end
    )
  ) STORED null,
  constraint ai_paper_trader_runs_pkey primary key (id),
  constraint ai_paper_trader_runs_session_id_candle_close_at_key unique (session_id, candle_close_at),
  constraint ai_paper_trader_runs_session_id_fkey foreign KEY (session_id) references ai_paper_trader_sessions (id),
  constraint ai_paper_trader_runs_buy_probability_check check (
    (
      (buy_probability >= (0)::numeric)
      and (buy_probability <= (1)::numeric)
    )
  ),
  constraint ai_paper_trader_runs_cash_after_check check (
    (
      (cash_after >= (0)::numeric)
      and (cash_after < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_cash_before_check check (
    (
      (cash_before >= (0)::numeric)
      and (cash_before < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_check check (
    (
      (
        (action = 'ERROR'::text)
        and (error_code is not null)
        and (buy_probability is null)
        and (sell_probability is null)
        and (selected_signal is null)
        and (trade_fraction is null)
        and (market is null)
        and (mark_price is null)
        and (quote_observed_at is null)
      )
      or (
        (action <> 'ERROR'::text)
        and (error_code is null)
        and (market is not null)
        and (mark_price is not null)
        and (quote_observed_at is not null)
        and (
          (
            (buy_probability is not null)
            and (sell_probability is not null)
            and (
              abs(
                (
                  (buy_probability + sell_probability) - (1)::numeric
                )
              ) <= 0.000001
            )
            and (
              selected_signal = case
                when (buy_probability >= sell_probability) then 'BUY'::text
                else 'SELL'::text
              end
            )
          )
          or (
            (action = any (array['HOLD'::text, 'SELL'::text]))
            and (buy_probability is null)
            and (sell_probability is null)
            and (selected_signal is null)
          )
        )
      )
    )
  ),
  constraint ai_paper_trader_runs_check1 check (
    (
      (
        (action = 'HOLD'::text)
        and (trade_fraction is null)
        and (skip_reason is null)
        and (
          (buy_probability is null)
          or (GREATEST(buy_probability, sell_probability) <= (1)::numeric)
        )
      )
      or (
        (action = 'BUY'::text)
        and (selected_signal = 'BUY'::text)
        and (GREATEST(buy_probability, sell_probability) >= 0.50)
        and (trade_fraction is not null)
        and (skip_reason is null)
      )
      or (
        (action = 'SELL'::text)
        and (trade_fraction is not null)
        and (skip_reason is null)
        and (
          (selected_signal is null)
          or (
            (selected_signal = 'SELL'::text)
            and (GREATEST(buy_probability, sell_probability) >= 0.50)
          )
        )
      )
      or (
        (action = 'SKIP'::text)
        and (skip_reason is not null)
        and (GREATEST(buy_probability, sell_probability) >= 0.50)
        and (trade_fraction is not null)
      )
      or (
        (action = 'ERROR'::text)
        and (skip_reason is null)
      )
    )
  ),
  constraint ai_paper_trader_runs_error_code_check check (
    (
      error_code = any (
        array[
          'market_data_failed'::text,
          'indicator_failed'::text,
          'model_failed'::text,
          'invalid_model_response'::text
        ]
      )
    )
  ),
  constraint ai_paper_trader_runs_fee_amount_check check (
    (
      (fee_amount >= (0)::numeric)
      and (fee_amount < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_fee_rate_check check (
    (
      (fee_rate >= (0)::numeric)
      and (fee_rate < 0.1)
    )
  ),
  constraint ai_paper_trader_runs_fill_check check (
    (
      (
        (
          (action = any (array['BUY'::text, 'SELL'::text]))
          and ((selected_signal is null) or (selected_signal = action))
          and (
            notional_usdt = trunc((fill_price * quantity_asset), 24)
          )
          and (
            (
              (action = 'BUY'::text)
              and (notional_usdt >= (5)::numeric)
              and (fee_asset = "left" (symbol, '-4'::integer))
              and (
                fee_amount = trunc((quantity_asset * fee_rate), 24)
              )
              and (cash_after = (cash_before - notional_usdt))
              and (
                asset_after = ((asset_before + quantity_asset) - fee_amount)
              )
            )
            or (
              (action = 'SELL'::text)
              and (notional_usdt > (0)::numeric)
              and (
                fee_asset = case
                  when (symbol ~~ '%_IDR'::text) then 'IDR'::text
                  else 'USDT'::text
                end
              )
              and (
                fee_amount = trunc((notional_usdt * fee_rate), 24)
              )
              and (
                cash_after = ((cash_before + notional_usdt) - fee_amount)
              )
              and (asset_after = (asset_before - quantity_asset))
            )
          )
        )
        or (
          (
            action = any (array['HOLD'::text, 'SKIP'::text, 'ERROR'::text])
          )
          and (fill_price is null)
          and (quantity_asset is null)
          and (notional_usdt is null)
          and (fee_asset is null)
          and (fee_rate is null)
          and (fee_amount is null)
          and (cash_after = cash_before)
          and (asset_after = asset_before)
        )
      ) is true
    )
  ),
  constraint ai_paper_trader_runs_fill_price_check check (
    (
      (fill_price > (0)::numeric)
      and (fill_price < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_indicators_check check ((jsonb_typeof(indicators) = 'object'::text)),
  constraint ai_paper_trader_runs_mark_price_check check (
    (
      (mark_price > (0)::numeric)
      and (mark_price < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_market_check check (
    (
      (market is null)
      or (jsonb_typeof(market) = 'object'::text)
    )
  ),
  constraint ai_paper_trader_runs_model_id_nonempty check (
    (
      length(
        TRIM(
          both
          from
            model_id
        )
      ) > 0
    )
  ),
  constraint ai_paper_trader_runs_notional_usdt_check check (
    (
      (notional_usdt > (0)::numeric)
      and (notional_usdt < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_quantity_asset_check check (
    (
      (quantity_asset > (0)::numeric)
      and (quantity_asset < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_rotation_check check (
    (
      (rotation is null)
      or (
        (
          (jsonb_typeof(rotation) = 'object'::text)
          and (
            ((rotation ->> 'from_symbol'::text) ~~ '_%USDT'::text)
            or ((rotation ->> 'from_symbol'::text) ~~ '_%_IDR'::text)
          )
          and ((rotation ->> 'from_symbol'::text) <> symbol)
          and (asset_before = (0)::numeric)
          and (
            ((rotation ->> 'cash_after'::text))::numeric = cash_before
          )
          and (
            ((rotation ->> 'cash_before'::text))::numeric >= (0)::numeric
          )
          and (
            (
              (
                ((rotation ->> 'quantity'::text))::numeric = (0)::numeric
              )
              and (
                ((rotation ->> 'cash_before'::text))::numeric = cash_before
              )
              and (
                not (
                  rotation ?| array[
                    'fill_price'::text,
                    'notional_usdt'::text,
                    'fee_usdt'::text,
                    'fee_rate'::text,
                    'quote_observed_at'::text
                  ]
                )
              )
            )
            or (
              (
                ((rotation ->> 'quantity'::text))::numeric > (0)::numeric
              )
              and (
                ((rotation ->> 'fill_price'::text))::numeric > (0)::numeric
              )
              and (
                (rotation ->> 'quote_observed_at'::text) <> ''::text
              )
              and (
                ((rotation ->> 'notional_usdt'::text))::numeric > (0)::numeric
              )
              and (
                ((rotation ->> 'notional_usdt'::text))::numeric = trunc(
                  (
                    ((rotation ->> 'quantity'::text))::numeric * ((rotation ->> 'fill_price'::text))::numeric
                  ),
                  24
                )
              )
              and (
                ((rotation ->> 'fee_rate'::text))::numeric >= (0)::numeric
              )
              and (
                ((rotation ->> 'fee_rate'::text))::numeric < 0.1
              )
              and (
                ((rotation ->> 'fee_usdt'::text))::numeric = trunc(
                  (
                    ((rotation ->> 'notional_usdt'::text))::numeric * ((rotation ->> 'fee_rate'::text))::numeric
                  ),
                  24
                )
              )
              and (
                cash_before = (
                  (
                    ((rotation ->> 'cash_before'::text))::numeric + ((rotation ->> 'notional_usdt'::text))::numeric
                  ) - ((rotation ->> 'fee_usdt'::text))::numeric
                )
              )
            )
          )
        ) is true
      )
    )
  ),
  constraint ai_paper_trader_runs_selected_signal_check check (
    (
      selected_signal = any (array['BUY'::text, 'SELL'::text])
    )
  ),
  constraint ai_paper_trader_runs_sell_probability_check check (
    (
      (sell_probability >= (0)::numeric)
      and (sell_probability <= (1)::numeric)
    )
  ),
  constraint ai_paper_trader_runs_symbol_check check (
    (
      (symbol ~~ '_%USDT'::text)
      or (symbol ~~ '_%_IDR'::text)
    )
  ),
  constraint ai_paper_trader_runs_action_check check (
    (
      action = any (
        array[
          'BUY'::text,
          'SELL'::text,
          'HOLD'::text,
          'SKIP'::text,
          'ERROR'::text
        ]
      )
    )
  ),
  constraint ai_paper_trader_runs_trade_fraction_check check (
    (
      (trade_fraction > (0)::numeric)
      and (trade_fraction <= (1)::numeric)
    )
  ),
  constraint ai_paper_trader_runs_asset_after_check check (
    (
      (asset_after >= (0)::numeric)
      and (asset_after < 'Infinity'::numeric)
    )
  ),
  constraint ai_paper_trader_runs_asset_before_check check (
    (
      (asset_before >= (0)::numeric)
      and (asset_before < 'Infinity'::numeric)
    )
  )
) TABLESPACE pg_default;

create index IF not exists ai_paper_trader_runs_session_latest on public.ai_paper_trader_runs using btree (session_id, candle_close_at desc) TABLESPACE pg_default;

-- 3. Admin allowlist (UID-locked write access for /admin)
create table public.ai_paper_trader_admins (
  user_id uuid not null,
  created_at timestamp with time zone not null default now(),
  constraint ai_paper_trader_admins_pkey primary key (user_id),
  constraint ai_paper_trader_admins_user_id_fkey foreign key (user_id) references auth.users (id) on delete cascade
) TABLESPACE pg_default;
