alter table public.replies_coverage_gaps
  drop constraint replies_coverage_gaps_reason_check;

alter table public.replies_coverage_gaps
  add constraint replies_coverage_gaps_reason_check
    check (reason in ('expired_horizon', 'budget', 'error', 'run_time_slice'));
