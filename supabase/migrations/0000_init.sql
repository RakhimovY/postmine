

create extension if not exists pgcrypto; -- gen_random_uuid()

create schema if not exists private;


create type post_status as enum
  ('draft','pending_approval','changes_requested','approved','scheduled','publishing','done','blocked');
create type target_status as enum
  ('queued','publishing','published','failed','skipped');
create type platform as enum
  ('telegram','devto','threads','x','linkedin');
create type member_role as enum
  ('owner','member','client');
create type account_status as enum
  ('ok','expiring','expired');
create type api_key_scope as enum
  ('workspace','multi');


create table workspaces (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid not null references auth.users (id) on delete cascade,
  name              text not null,
  slug              text not null unique,
  client_email      text,
  client_language   text,
  timezone          text,                    -- NULL = use browser tz; captured first load (§ 4)
  logo_path         text,
  color             text,
  approval_required boolean not null default false,
  status            text not null default 'active',  -- active | locked
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create table workspace_members (
  workspace_id uuid not null references workspaces (id) on delete cascade,
  user_id      uuid not null references auth.users (id) on delete cascade,
  role         member_role not null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table billing_account (
  owner_id              uuid primary key references auth.users (id) on delete cascade,
  polar_customer_id     text,
  plan                  text not null default 'none',   -- none|trialing|solo|agency|agency_plus
  status                text not null default 'none',   -- none|trialing|active|past_due|canceled|revoked
  polar_subscription_id text unique,
  current_period_end    timestamptz,
  cancel_at_period_end  boolean not null default false,
  last_event_at         timestamptz,                    -- webhook ordering guard (§ 5)
  max_workspaces        int not null default 1,
  max_seats             int not null default 1,
  founding              boolean not null default false,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create table social_accounts (
  id                    uuid primary key default gen_random_uuid(),
  workspace_id          uuid not null references workspaces (id) on delete cascade,
  platform              platform not null,
  account_ref           text not null,        -- chat id / username / user URN
  display_name          text,
  language              text not null default 'en',
  encrypted_credentials text,                 -- AES-256-GCM, key in env CREDENTIALS_ENCRYPTION_KEY
  status                account_status not null default 'ok',
  token_expires_at      timestamptz,
  disconnected_at       timestamptz,          -- soft delete; never hard-deleted while targets reference it
  meta                  jsonb not null default '{}',  -- e.g. X subscription_type, TG chatId
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create table posts (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces (id) on delete cascade,
  author_id           uuid not null references auth.users (id) on delete cascade,
  source_text         text,
  media_paths         text[] not null default '{}',
  status              post_status not null default 'draft',
  scheduled_at        timestamptz,
  claimed_at          timestamptz,            -- set by publish claim; drives stale-claim reaper
  tone                text,                   -- preset id | 'my-tone'
  custom_instructions text,
  options_json        jsonb not null default '{}',  -- emoji/hashtags/cta/length
  content_hash        text,                   -- Layer B approvals only; unused in A
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table post_targets (
  id            uuid primary key default gen_random_uuid(),
  post_id       uuid not null references posts (id) on delete cascade,
  platform      platform not null,
  account_id    uuid not null references social_accounts (id) on delete restrict,
  payload       jsonb not null default '{}',  -- {text|segments[], title?, tags?, canonicalUrl?, published?, topicTag?, firstComment?, language, mediaPaths?}
  status        target_status not null default 'queued',
  tone_override text,
  error_code    text,
  error_message text,
  attempt_count int not null default 0,
  segment_state jsonb,                         -- ordered array of completed publish STEPS {kind, remote_post_id?, permalink?}
  published_at  timestamptz,
  remote_post_id text,
  permalink     text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (post_id, platform)
);

create table tone_profiles (
  workspace_id uuid primary key references workspaces (id) on delete cascade,
  profile_json jsonb not null default '{}',
  source       text not null default 'preset',  -- preset | detected
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table api_keys (
  id           uuid primary key default gen_random_uuid(),
  owner_id     uuid not null references auth.users (id) on delete cascade,
  workspace_id uuid references workspaces (id) on delete cascade,  -- null only when scope='multi'
  scope        api_key_scope not null default 'workspace',
  name         text not null,
  key_hash     text not null unique,    -- sha256 of pm_sk_...
  key_prefix   text not null,           -- first 12 chars for display
  last_used_at timestamptz,
  revoked_at   timestamptz,
  created_at   timestamptz not null default now()
);

create table usage_counters (
  owner_id          uuid not null references auth.users (id) on delete cascade,
  period            text not null,           -- 'YYYY-MM'
  adapt_rounds      int not null default 0,
  published_targets int not null default 0,
  x_spend_cents     int not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  primary key (owner_id, period)
);

create table webhook_events (
  event_id    text primary key,
  event_type  text,
  received_at timestamptz not null default now()
);


create table approvals (
  id            uuid primary key default gen_random_uuid(),
  post_id       uuid not null references posts (id) on delete cascade,
  token_hash    text not null unique,
  content_hash  text,
  status        text not null default 'pending',  -- pending | approved | changes_requested
  approver_name text,
  client_comment text,
  sent_at       timestamptz,
  opened_at     timestamptz,
  decided_at    timestamptz,
  decided_ip    inet,
  created_at    timestamptz not null default now()
);

create table invites (
  id            uuid primary key default gen_random_uuid(),
  email         text not null,
  workspace_ids uuid[] not null default '{}',
  role          member_role not null,
  token         text not null unique,
  expires_at    timestamptz,
  invited_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now()
);

create table connect_invites (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces (id) on delete cascade,
  token        text not null unique,
  expires_at   timestamptz,
  status       text not null default 'sent',  -- sent | opened | connected | expired
  created_at   timestamptz not null default now()
);


create unique index social_accounts_ws_platform_active
  on social_accounts (workspace_id, platform) where disconnected_at is null;

create index social_accounts_workspace_id on social_accounts (workspace_id);
create index posts_workspace_id           on posts (workspace_id);
create index post_targets_post_id         on post_targets (post_id);
create index post_targets_account_id      on post_targets (account_id);
create index workspace_members_ws_user    on workspace_members (workspace_id, user_id);
create index api_keys_owner_id            on api_keys (owner_id);
create index api_keys_workspace_id        on api_keys (workspace_id);

create index posts_status_scheduled_at on posts (status, scheduled_at);


create or replace function touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger posts_touch        before update on posts        for each row execute function touch_updated_at();
create trigger post_targets_touch before update on post_targets for each row execute function touch_updated_at();


create or replace function private.user_workspace_ids() returns setof uuid
language sql security definer stable set search_path = public as $$
  select workspace_id from workspace_members where user_id = auth.uid()
$$;


alter table workspaces        enable row level security;
alter table workspace_members enable row level security;
alter table billing_account   enable row level security;
alter table social_accounts   enable row level security;
alter table posts             enable row level security;
alter table post_targets      enable row level security;
alter table tone_profiles     enable row level security;
alter table api_keys          enable row level security;
alter table usage_counters    enable row level security;
alter table webhook_events    enable row level security;  -- no policies → service-role only
alter table approvals         enable row level security;
alter table invites           enable row level security;
alter table connect_invites   enable row level security;

create policy workspaces_select on workspaces for select
  using (id in (select private.user_workspace_ids()));
create policy workspaces_insert on workspaces for insert
  with check (owner_id = auth.uid());
create policy workspaces_update on workspaces for update
  using (id in (select private.user_workspace_ids()))
  with check (id in (select private.user_workspace_ids()));
create policy workspaces_delete on workspaces for delete
  using (id in (select private.user_workspace_ids()));

create policy workspace_members_select on workspace_members for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy workspace_members_insert on workspace_members for insert
  with check (workspace_id in (select private.user_workspace_ids()));
create policy workspace_members_update on workspace_members for update
  using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy workspace_members_delete on workspace_members for delete
  using (workspace_id in (select private.user_workspace_ids()));

create policy billing_account_select on billing_account for select
  using (owner_id = auth.uid());
create policy billing_account_insert on billing_account for insert
  with check (owner_id = auth.uid());
create policy billing_account_update on billing_account for update
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());
create policy billing_account_delete on billing_account for delete
  using (owner_id = auth.uid());

create policy social_accounts_select on social_accounts for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy social_accounts_insert on social_accounts for insert
  with check (workspace_id in (select private.user_workspace_ids()));
create policy social_accounts_update on social_accounts for update
  using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy social_accounts_delete on social_accounts for delete
  using (workspace_id in (select private.user_workspace_ids()));

create policy posts_select on posts for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy posts_insert on posts for insert
  with check (workspace_id in (select private.user_workspace_ids()));
create policy posts_update on posts for update
  using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy posts_delete on posts for delete
  using (workspace_id in (select private.user_workspace_ids()));

create policy post_targets_select on post_targets for select
  using (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));
create policy post_targets_insert on post_targets for insert
  with check (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));
create policy post_targets_update on post_targets for update
  using (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())))
  with check (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));
create policy post_targets_delete on post_targets for delete
  using (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));

create policy tone_profiles_select on tone_profiles for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy tone_profiles_insert on tone_profiles for insert
  with check (workspace_id in (select private.user_workspace_ids()));
create policy tone_profiles_update on tone_profiles for update
  using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy tone_profiles_delete on tone_profiles for delete
  using (workspace_id in (select private.user_workspace_ids()));

create policy api_keys_select on api_keys for select
  using (owner_id = auth.uid());
create policy api_keys_insert on api_keys for insert
  with check (owner_id = auth.uid());
create policy api_keys_update on api_keys for update
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());
create policy api_keys_delete on api_keys for delete
  using (owner_id = auth.uid());

create policy usage_counters_select on usage_counters for select
  using (owner_id = auth.uid());
create policy usage_counters_insert on usage_counters for insert
  with check (owner_id = auth.uid());
create policy usage_counters_update on usage_counters for update
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid());
create policy usage_counters_delete on usage_counters for delete
  using (owner_id = auth.uid());


create policy approvals_select on approvals for select
  using (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));
create policy approvals_insert on approvals for insert
  with check (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));
create policy approvals_update on approvals for update
  using (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())))
  with check (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));
create policy approvals_delete on approvals for delete
  using (post_id in (select id from posts where workspace_id in (select private.user_workspace_ids())));

create policy connect_invites_select on connect_invites for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy connect_invites_insert on connect_invites for insert
  with check (workspace_id in (select private.user_workspace_ids()));
create policy connect_invites_update on connect_invites for update
  using (workspace_id in (select private.user_workspace_ids()))
  with check (workspace_id in (select private.user_workspace_ids()));
create policy connect_invites_delete on connect_invites for delete
  using (workspace_id in (select private.user_workspace_ids()));

create policy invites_select on invites for select
  using (invited_by = auth.uid());
create policy invites_insert on invites for insert
  with check (invited_by = auth.uid());
create policy invites_update on invites for update
  using (invited_by = auth.uid())
  with check (invited_by = auth.uid());
create policy invites_delete on invites for delete
  using (invited_by = auth.uid());


create or replace function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  ws_id uuid;
begin
  insert into workspaces (owner_id, name, slug)
    values (new.id, 'My workspace', 'ws-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10))
    returning id into ws_id;
  insert into workspace_members (workspace_id, user_id, role)
    values (ws_id, new.id, 'owner')
    on conflict (workspace_id, user_id) do nothing;
  insert into billing_account (owner_id)
    values (new.id)
    on conflict (owner_id) do nothing;
  return new;
exception when others then
  raise warning 'handle_new_user failed for user %: %', new.id, sqlerrm;
  return new;
end;
$$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function private.handle_new_user();


insert into storage.buckets (id, name, public)
  values ('media', 'media', true)
  on conflict (id) do nothing;

create policy media_public_read on storage.objects for select
  using (bucket_id = 'media');

create policy media_authenticated_insert on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'media'
    and (storage.foldername(name))[1]::uuid in (select private.user_workspace_ids())
  );


create or replace function resolve_post_status(p_post_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update posts
     set status = 'done'
   where id = p_post_id
     and status = 'publishing'
     and not exists (
       select 1 from post_targets t
        where t.post_id = p_post_id
          and t.status not in ('published','failed','skipped')
     );
end;
$$;

create or replace function post_partially_published(p_post_id uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from post_targets t
     where t.post_id = p_post_id
       and (
         t.status = 'published'
         or (t.segment_state is not null and jsonb_array_length(t.segment_state) > 0)
       )
  )
$$;

create or replace function claim_target(p_target_id uuid) returns post_targets
language plpgsql security definer set search_path = public as $$
declare
  r post_targets;
begin
  update post_targets
     set status = 'publishing'
   where id = p_target_id
     and status = 'queued'
  returning * into r;
  return r;  -- NULL row if nothing was claimed (already-published targets never re-published)
end;
$$;

create or replace function claim_retry_target(p_target_id uuid, p_new_account_id uuid) returns post_targets
language plpgsql security definer set search_path = public as $$
declare
  v_post_id     uuid;
  v_target_stat target_status;
  v_post_stat   post_status;
  v_old_ref     text;
  v_new_ref     text;
  r post_targets;
begin
  select t.post_id, t.status, oa.account_ref
    into v_post_id, v_target_stat, v_old_ref
    from post_targets t
    join social_accounts oa on oa.id = t.account_id
   where t.id = p_target_id
   for update of t;

  if v_post_id is null then
    raise exception 'target_not_found';
  end if;

  select status into v_post_stat from posts where id = v_post_id;

  if v_post_stat not in ('done','publishing') then
    raise exception 'retry_rejected_blocked';  -- "edit the post instead"
  end if;

  if v_target_stat not in ('failed','skipped') then
    raise exception 'retry_target_not_eligible';  -- only failed/skipped targets are retryable
  end if;

  select account_ref into v_new_ref from social_accounts where id = p_new_account_id;

  update posts
     set status = 'publishing'
   where id = v_post_id
     and status = 'done';

  update post_targets
     set status        = 'publishing',
         account_id    = p_new_account_id,
         attempt_count = 0,
         error_code    = null,
         error_message = null,
         segment_state = case
                           when v_old_ref is distinct from v_new_ref
                                and segment_state is not null
                                and jsonb_array_length(segment_state) > 0
                           then null
                           else segment_state
                         end
   where id = p_target_id
     and status in ('failed','skipped')
  returning * into r;

  return r;
end;
$$;

create or replace function bump_usage(
  p_owner_id uuid, p_period text, p_field text, p_amount int default 1
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_field not in ('adapt_rounds','published_targets','x_spend_cents') then
    raise exception 'bump_usage: unknown field %', p_field;
  end if;

  insert into usage_counters (owner_id, period, adapt_rounds, published_targets, x_spend_cents)
    values (
      p_owner_id, p_period,
      case when p_field = 'adapt_rounds'      then p_amount else 0 end,
      case when p_field = 'published_targets' then p_amount else 0 end,
      case when p_field = 'x_spend_cents'     then p_amount else 0 end
    )
  on conflict (owner_id, period) do update set
    adapt_rounds      = usage_counters.adapt_rounds      + (case when p_field = 'adapt_rounds'      then p_amount else 0 end),
    published_targets = usage_counters.published_targets + (case when p_field = 'published_targets' then p_amount else 0 end),
    x_spend_cents     = usage_counters.x_spend_cents     + (case when p_field = 'x_spend_cents'     then p_amount else 0 end),
    updated_at        = now();
end;
$$;

create or replace function ensure_workspace(p_user_id uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  ws_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext(p_user_id::text));

  select id into ws_id
    from workspaces
   where owner_id = p_user_id
   order by created_at
   limit 1;

  if ws_id is null then
    insert into workspaces (owner_id, name, slug)
      values (p_user_id, 'My workspace', 'ws-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10))
      returning id into ws_id;
  end if;

  insert into workspace_members (workspace_id, user_id, role)
    values (ws_id, p_user_id, 'owner')
    on conflict (workspace_id, user_id) do nothing;

  insert into billing_account (owner_id)
    values (p_user_id)
    on conflict (owner_id) do nothing;

  return ws_id;
end;
$$;

create or replace function claim_due_posts(p_now timestamptz) returns setof uuid
language plpgsql security definer set search_path = public as $$
declare
  v_stale constant interval := interval '10 minutes';
  rec record;
begin
  update posts p
     set status = 'blocked'
   where p.status = 'scheduled'
     and p.scheduled_at <= p_now
     and not exists (
       select 1 from billing_account b
        where b.owner_id = (select owner_id from workspaces w where w.id = p.workspace_id)
          and (
            b.status in ('trialing','active')
            or (b.status = 'canceled' and b.current_period_end > p_now)
          )
     );

  for rec in
    select p.id
      from posts p
     where p.status = 'publishing'
       and p.claimed_at < p_now - v_stale
       and not exists (
         select 1 from post_targets t
          where t.post_id = p.id
            and t.status not in ('published','failed','skipped')
       )
  loop
    perform resolve_post_status(rec.id);
  end loop;

  for rec in
    select p.id
      from posts p
     where p.status = 'publishing'
       and p.claimed_at < p_now - v_stale
       and exists (  -- still has unfinished targets (else handled by sweep (b))
         select 1 from post_targets t
          where t.post_id = p.id
            and t.status not in ('published','failed','skipped')
       )
       and not exists (  -- owner EXPIRED
         select 1 from billing_account b
          where b.owner_id = (select owner_id from workspaces w where w.id = p.workspace_id)
            and (
              b.status in ('trialing','active')
              or (b.status = 'canceled' and b.current_period_end > p_now)
            )
       )
  loop
    if post_partially_published(rec.id) then
      update post_targets
         set status = 'skipped', error_code = 'billing'
       where post_id = rec.id
         and status in ('queued','publishing');
      perform resolve_post_status(rec.id);  -- → done (history immutable)
    else
      update post_targets
         set status = 'queued'
       where post_id = rec.id
         and status = 'publishing';
      update posts set status = 'blocked' where id = rec.id;
    end if;
  end loop;

  for rec in
    update posts p
       set status = 'publishing', claimed_at = p_now
     where p.id in (
       select cand.id
         from posts cand
         join workspaces w      on w.id = cand.workspace_id
         join billing_account b on b.owner_id = w.owner_id
        where (
                (cand.status = 'scheduled' and cand.scheduled_at <= p_now)
                or (
                     cand.status = 'publishing'
                     and cand.claimed_at < p_now - v_stale
                     and exists (
                       select 1 from post_targets t
                        where t.post_id = cand.id
                          and t.status not in ('published','failed','skipped')
                     )
                   )
              )
          and (
                b.status in ('trialing','active')
                or (b.status = 'canceled' and b.current_period_end > p_now)
              )
        for update of cand skip locked
     )
    returning p.id
  loop
    update post_targets
       set status = 'queued'
     where post_id = rec.id
       and status = 'publishing'
       and updated_at < p_now - v_stale;

    return next rec.id;
  end loop;

  return;
end;
$$;


grant usage on schema public to anon, authenticated, service_role;

grant select, insert, update, delete on all tables in schema public
  to anon, authenticated, service_role;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;

alter default privileges in schema public
  grant select, insert, update, delete on tables to anon, authenticated, service_role;
alter default privileges in schema public
  revoke execute on functions from public;
