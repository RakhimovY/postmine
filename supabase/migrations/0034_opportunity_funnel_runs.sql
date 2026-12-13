
create table public.opportunity_funnel_runs (
  id              bigint generated always as identity primary key,
  created_at      timestamptz not null default now(),
  scan_id         uuid not null,
  workspace_id    uuid not null,
  project_id      uuid not null,
  source          text not null
    check (source in ('x', 'reddit', 'hn', 'threads')),
  status          text not null
    check (status in ('completed', 'skipped', 'degraded')),
  zero_reason     text
    check (
      zero_reason is null
      or zero_reason in (
        'no_signal',
        'language_unsupported',
        'region_unsupported',
        'provider_error',
        'classifier_error'
      )
    ),
  queries_built   integer not null check (queries_built >= 0),
  fetched         integer not null check (fetched >= 0),
  classified      integer not null check (classified >= 0),
  qualified       integer not null check (qualified >= 0),
  kept            integer not null check (kept >= 0),
  reject_reasons  jsonb not null default '{}'::jsonb
    check (jsonb_typeof(reject_reasons) = 'object'),
  duration_ms     integer not null check (duration_ms >= 0),
  constraint opportunity_funnel_runs_project_fk
    foreign key (project_id, workspace_id)
    references public.projects (id, workspace_id)
    on delete cascade,
  constraint opportunity_funnel_runs_terminal_shape
    check ((
      (
        status = 'completed'
        and (
          (kept > 0 and zero_reason is null)
          or (kept = 0 and zero_reason = 'no_signal')
        )
      )
      or (
        status = 'skipped'
        and kept = 0
        and queries_built = 0
        and fetched = 0
        and classified = 0
        and qualified = 0
        and zero_reason in ('language_unsupported', 'region_unsupported')
      )
      or (
        status = 'degraded'
        and (
          (kept > 0 and zero_reason is null)
          or (kept = 0 and zero_reason in ('provider_error', 'classifier_error'))
        )
      )
    ) is true)
);

comment on table public.opportunity_funnel_runs is
  'append-only opportunity scan funnel. Scalar counts and categorical reject reasons only; never queries or candidate content.';
comment on column public.opportunity_funnel_runs.scan_id is
  'Groups the independently settled source rows produced by one user scan.';
comment on column public.opportunity_funnel_runs.reject_reasons is
  'Histogram keyed only by the fixed qualification taxonomy; no candidate samples or free text.';

create index opportunity_funnel_runs_project_created
  on public.opportunity_funnel_runs (project_id, created_at desc);
create index opportunity_funnel_runs_workspace_created
  on public.opportunity_funnel_runs (workspace_id, created_at desc);
create index opportunity_funnel_runs_scan
  on public.opportunity_funnel_runs (scan_id);

alter table public.opportunity_funnel_runs enable row level security;
revoke all on public.opportunity_funnel_runs from anon, authenticated;
grant select, insert on public.opportunity_funnel_runs to service_role;
revoke update, delete, truncate on public.opportunity_funnel_runs from service_role;
grant usage, select on sequence public.opportunity_funnel_runs_id_seq to service_role;
