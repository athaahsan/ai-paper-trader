-- Run once in the Supabase SQL Editor (pause your GAS trigger briefly while running).
-- Adds adjustable trailing take-profit support (trailing_stop_percent) to sessions
-- and grants authenticated admins UPDATE/INSERT on the new column.
-- 0 = fixed take profit; 0.01 = arm at +take_profit_percent, trail 1% behind peak.
begin;
set local lock_timeout = '5s';
lock table public.ai_paper_trader_sessions in access exclusive mode;

alter table public.ai_paper_trader_sessions
  drop constraint if exists ai_paper_trader_sessions_trailing_stop_percent_check;

alter table public.ai_paper_trader_sessions
  add column if not exists trailing_stop_percent numeric not null default 0.01;

alter table public.ai_paper_trader_sessions
  add constraint ai_paper_trader_sessions_trailing_stop_percent_check
    check (trailing_stop_percent >= 0 and trailing_stop_percent < 1);

grant update (trailing_stop_percent) on public.ai_paper_trader_sessions to authenticated;
grant insert (trailing_stop_percent) on public.ai_paper_trader_sessions to authenticated;

notify pgrst, 'reload schema';
commit;

-- Verify current session now exposes trailing_stop_percent:
select id, name, probability_threshold, min_trade_fraction, max_trade_fraction,
       take_profit_percent, trailing_stop_percent, stop_loss_percent
from public.ai_paper_trader_sessions
order by started_at desc, id desc
limit 1;
