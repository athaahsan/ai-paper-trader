-- Run once in the Supabase SQL Editor (pause your GAS trigger briefly while running).
-- 1. Unlocks probability_threshold so it can be tuned between 50% and 99.9%.
-- 2. Adds an explicit admin allowlist table (public.ai_paper_trader_admins).
-- 3. Grants authenticated admin users UPDATE + INSERT on ai_paper_trader_sessions
--    while keeping anon strictly SELECT-only.
-- Does NOT modify your current active session values or existing run history.
begin;
set local lock_timeout = '5s';
lock table public.ai_paper_trader_sessions, public.ai_paper_trader_runs
  in access exclusive mode;

-- 1. Unlock probability_threshold on sessions (keep default 0.67 and current rows unchanged).
alter table public.ai_paper_trader_sessions
  drop constraint if exists ai_paper_trader_sessions_probability_threshold_check;

alter table public.ai_paper_trader_sessions
  add constraint ai_paper_trader_sessions_probability_threshold_check
    check (probability_threshold >= 0.50 and probability_threshold < 1);

-- 2. Update runs action/probability check so any session threshold in [0.50, 1) is valid.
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
        or GREATEST(buy_probability, sell_probability) < 1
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

-- 3. Explicit admin allowlist table (UID-locked; even if signups are enabled, only listed UIDs can write).
create table if not exists public.ai_paper_trader_admins (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamp with time zone not null default now()
);

alter table public.ai_paper_trader_admins enable row level security;

revoke all on public.ai_paper_trader_admins from anon, authenticated;
grant select on public.ai_paper_trader_admins to authenticated;

drop policy if exists "admin can read own membership" on public.ai_paper_trader_admins;
create policy "admin can read own membership"
  on public.ai_paper_trader_admins
  for select
  to authenticated
  using (auth.uid() = user_id);

-- 4. Keep anon strictly SELECT-only; allow listed admins to update session tuning & insert fresh sessions.
revoke insert, update, delete on public.ai_paper_trader_sessions from anon, authenticated;
revoke insert, update, delete on public.ai_paper_trader_runs from anon, authenticated;

grant select on public.ai_paper_trader_sessions to anon, authenticated;
grant select on public.ai_paper_trader_runs to anon, authenticated;

grant update (
  name,
  probability_threshold,
  min_trade_fraction,
  max_trade_fraction,
  fee_rate,
  buy_fee_rate,
  sell_fee_rate,
  take_profit_percent,
  stop_loss_percent
) on public.ai_paper_trader_sessions to authenticated;

grant insert (
  name,
  timeframe,
  initial_cash_usdt,
  probability_threshold,
  min_trade_fraction,
  max_trade_fraction,
  minimum_trade_usdt,
  fee_rate,
  buy_fee_rate,
  sell_fee_rate,
  take_profit_percent,
  stop_loss_percent
) on public.ai_paper_trader_sessions to authenticated;

drop policy if exists "admins can update sessions" on public.ai_paper_trader_sessions;
create policy "admins can update sessions"
  on public.ai_paper_trader_sessions
  for update
  to authenticated
  using (
    exists (
      select 1
      from public.ai_paper_trader_admins
      where user_id = auth.uid()
    )
  )
  with check (
    exists (
      select 1
      from public.ai_paper_trader_admins
      where user_id = auth.uid()
    )
  );

drop policy if exists "admins can insert sessions" on public.ai_paper_trader_sessions;
create policy "admins can insert sessions"
  on public.ai_paper_trader_sessions
  for insert
  to authenticated
  with check (
    exists (
      select 1
      from public.ai_paper_trader_admins
      where user_id = auth.uid()
    )
  );

notify pgrst, 'reload schema';
commit;

-- NEXT STEP: Grant your own Supabase Auth user admin access by running this line
-- with your User UID (from Supabase Dashboard -> Authentication -> Users, or sign in at /admin to copy it):
-- insert into public.ai_paper_trader_admins (user_id) values ('PASTE-YOUR-USER-UID-HERE');
