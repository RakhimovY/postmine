
create table public.context_history (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  project_id uuid not null references public.projects (id) on delete cascade,
  entity_kind text not null check (entity_kind in ('context', 'product')),
  entity_id uuid not null,
  field text not null check (field in (
    'about', 'rules', 'style_audience', 'style_vocabulary', 'interests', 'creators',
    'description', 'audience', 'problem', 'always_link', 'updates')),
  value jsonb,
  source text not null check (source in ('agent', 'restore')),
  key_id uuid references public.api_keys (id) on delete set null,
  created_at timestamptz not null default now()
);

create index context_history_lookup_idx on public.context_history (project_id, entity_kind, entity_id, field, created_at desc);

alter table public.context_history enable row level security;

revoke all on public.context_history from public, anon, authenticated;
grant select (id, user_id, project_id, entity_kind, entity_id, field, value, source, key_id, created_at)
  on public.context_history to authenticated;
grant select, insert, delete on public.context_history to service_role;

create policy context_history_owner_select on public.context_history for select to authenticated
  using (user_id = (select auth.uid()));
