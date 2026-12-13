alter table public.replies_coverage_gaps
  add column run_id uuid,
  add column run_trigger text
    check (run_trigger is null or run_trigger in ('manual', 'auto', 'other'));

create index replies_coverage_gaps_run_idx
  on public.replies_coverage_gaps (workspace_id, user_id, x_account_id, run_id);
