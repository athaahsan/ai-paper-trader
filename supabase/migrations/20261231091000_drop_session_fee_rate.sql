-- Run AFTER deploying the updated frontend and pasting the updated gas/Code.gs.
-- Drops the legacy fee_rate column from ai_paper_trader_sessions (buy_fee_rate
-- and sell_fee_rate are used everywhere now; ai_paper_trader_runs.fee_rate stays).
begin;
set local lock_timeout = '5s';
lock table public.ai_paper_trader_sessions in access exclusive mode;

alter table public.ai_paper_trader_sessions
  drop constraint if exists ai_paper_trader_sessions_fee_rate_check,
  drop column if exists fee_rate;

notify pgrst, 'reload schema';
commit;
