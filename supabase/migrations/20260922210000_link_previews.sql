
create table public.link_previews (
  url_normalized text primary key check (length(url_normalized) <= 2048),
  preview jsonb check (preview is null or jsonb_typeof(preview) = 'object'),
  fetched_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index link_previews_expires_at on public.link_previews (expires_at);

alter table public.link_previews enable row level security;
revoke all on public.link_previews from public, anon, authenticated;
grant all on public.link_previews to service_role;

comment on table public.link_previews is
  'TTL cache of public OG/meta link previews, keyed by normalized URL. Workspace-independent
   public data; service-role only. NULL preview = cached miss, never "not yet fetched".';
