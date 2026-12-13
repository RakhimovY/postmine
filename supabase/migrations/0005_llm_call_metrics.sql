
create table llm_call_metrics (
  id            bigint generated always as identity primary key,
  generated_at  timestamptz not null default now(),
  workspace_id  uuid,                         -- soft reference (no FK); nullable
  platform      text        not null,
  model         text        not null,
  duration_ms   double precision not null,    -- RAW generateObject latency for THIS call
  timeout_hit   boolean     not null,         -- aborted by the per-call timeout (TimeoutError)
  prompt_chars  integer     not null,         -- prompt LENGTH only, never the prompt body
  attempt       integer     not null,         -- 1-based transient-retry attempt within a pass
  corrections   integer     not null,         -- 0 = first draft; 1.. = over-limit compress pass
  error_name    text,                         -- null on success; the error class name otherwise
  cache_hit     boolean     not null default false
);

comment on table llm_call_metrics is
  'per-generateObject-call adapt observability. Metadata/counts ONLY - never any post text, adapted text, or prompt body. Written fire-and-forget by the service role.';
comment on column llm_call_metrics.duration_ms is
  'RAW generateObject latency for THIS call alone (ms), measured separately from the retry/correction loop.';
comment on column llm_call_metrics.workspace_id is
  'Soft reference to workspaces.id (no FK so a fire-and-forget insert never fails on a race / never blocks workspace deletion). Nullable.';
comment on column llm_call_metrics.prompt_chars is
  'Prompt LENGTH only (no prompt body is ever stored).';

create index llm_call_metrics_generated_at on llm_call_metrics (generated_at desc);
create index llm_call_metrics_model        on llm_call_metrics (model);
create index llm_call_metrics_error_name   on llm_call_metrics (error_name);

alter table llm_call_metrics enable row level security;  -- no policies → service-role only

grant select, insert on llm_call_metrics to service_role;
