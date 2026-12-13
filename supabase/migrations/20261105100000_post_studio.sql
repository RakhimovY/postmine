
create table public.studio_accounts (
  user_id        uuid        primary key references auth.users (id) on delete cascade,
  workspace_id   uuid        not null references workspaces (id) on delete cascade,
  first_run_used boolean     not null default false,
  time_zone      text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create table public.studio_writers (
  id           uuid        primary key default gen_random_uuid(),
  workspace_id uuid        not null references workspaces (id) on delete cascade,
  user_id      uuid        not null references auth.users (id) on delete cascade,
  name         text        not null check (char_length(name) between 1 and 60),
  icon         text        not null,
  color        text        not null,
  about        text        not null check (about in ('profile', 'product', 'topic')),
  product_id   uuid        references products (id) on delete set null,
  topic        text        check (char_length(topic) >= 50),
  shape        text        not null check (shape in ('liked', 'popular', 'free')),
  keywords     text[]      not null default '{}' check (cardinality(keywords) <= 5),
  posts_per_run int        not null check (posts_per_run in (3, 6, 9)),
  schedule     text        not null check (schedule in ('onDemand', 'daily', 'weekly')),
  weekday      smallint    check (weekday between 0 and 6),   -- 0 = Monday .. 6 = Sunday; weekly only
  time         text        not null check (time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  time_zone    text        not null,
  active       boolean     not null default true,
  next_run_at  timestamptz,                                    -- null when on demand, paused or deleted
  deleted_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint studio_writers_topic_kind_check check ((about = 'topic') = (topic is not null)),
  constraint studio_writers_weekly_day_check check ((schedule = 'weekly') = (weekday is not null))
);
create index studio_writers_due on public.studio_writers (next_run_at) where active and deleted_at is null;

create table public.post_library_samples (
  id            uuid        primary key default gen_random_uuid(),
  x_post_id     text        not null,
  niche         text        not null,
  direction     text,
  format        text,
  skeleton      text,
  text          text        not null,
  author_handle text,
  likes         int,
  outlier       numeric,
  status        text        not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  source        text        not null check (source in ('spike', 'onboarding', 'topup')),
  collected_at  timestamptz not null default now(),
  reviewed_at   timestamptz,
  unique (x_post_id, niche)
);
create index post_library_samples_niche_status on public.post_library_samples (niche, status);

create table public.studio_runs (
  id           uuid        primary key default gen_random_uuid(),
  user_id      uuid        not null references auth.users (id) on delete cascade,
  writer_id    uuid        references studio_writers (id) on delete cascade,   -- null = Daily
  kind         text        not null check (kind in ('daily', 'writer')),
  status       text        not null default 'running' check (status in ('running', 'done', 'failed')),
  posts_target int         not null check (posts_target >= 0),
  posts_done   int         not null default 0,
  credits      int         not null default 0,
  free         boolean     not null default false,
  error_code   text,
  lease_until  timestamptz,
  lease_token  uuid        not null default gen_random_uuid(),
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  constraint studio_runs_kind_writer_check check ((kind = 'writer') = (writer_id is not null))
);
create unique index studio_runs_one_running_per_writer on public.studio_runs (writer_id) where status = 'running';

create table public.studio_posts (
  id             uuid        primary key default gen_random_uuid(),
  user_id        uuid        not null references auth.users (id) on delete cascade,
  workspace_id   uuid        not null references workspaces (id) on delete cascade,
  writer_id      uuid        references studio_writers (id) on delete set null,   -- writer posts: live writer
  run_id         uuid        not null references studio_runs (id) on delete cascade,
  sample_id      uuid        references post_library_samples (id) on delete set null,
  about          text        check (about in ('profile', 'product')),              -- Daily posts only
  about_label    text,
  shape          text        check (shape in ('liked', 'popular', 'free')),        -- Daily posts only
  batch_position int         check (batch_position between 1 and 4),               -- Daily batch order
  text           text        not null,
  status         text        not null default 'new'
    check (status in ('new', 'used', 'drafted', 'scheduled', 'posted', 'dismissed')),
  local_day      date        not null,
  created_at     timestamptz not null default now(),
  status_at      timestamptz not null default now()
);
create index studio_posts_user_day on public.studio_posts (user_id, local_day);
create index studio_posts_user_created on public.studio_posts (user_id, created_at);

create table public.studio_daily_batches (
  user_id     uuid        not null references auth.users (id) on delete cascade,
  local_day   date        not null,
  state       text        not null check (state in ('preparing', 'ready', 'failed')),
  attempts    int         not null default 0,
  lease_until timestamptz,
  run_id      uuid        references studio_runs (id) on delete set null,
  primary key (user_id, local_day)
);

create trigger studio_accounts_touch before update on public.studio_accounts
  for each row execute function touch_updated_at();
create trigger studio_writers_touch before update on public.studio_writers
  for each row execute function touch_updated_at();

alter table public.studio_accounts enable row level security;
alter table public.studio_writers enable row level security;
alter table public.studio_runs enable row level security;
alter table public.studio_posts enable row level security;
alter table public.studio_daily_batches enable row level security;
alter table public.post_library_samples enable row level security;

create policy studio_accounts_select on public.studio_accounts for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy studio_writers_select on public.studio_writers for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy studio_posts_select on public.studio_posts for select
  using (workspace_id in (select private.user_workspace_ids()));
create policy studio_runs_select on public.studio_runs for select
  using (user_id = (select auth.uid()));
create policy studio_daily_batches_select on public.studio_daily_batches for select
  using (user_id = (select auth.uid()));

revoke all on public.studio_accounts, public.studio_writers, public.studio_runs, public.studio_posts,
  public.studio_daily_batches, public.post_library_samples from anon;
revoke insert, update, delete, truncate on public.studio_accounts, public.studio_writers, public.studio_runs,
  public.studio_posts, public.studio_daily_batches from authenticated;
revoke all on public.post_library_samples from authenticated;
grant select on public.studio_accounts, public.studio_writers, public.studio_runs, public.studio_posts,
  public.studio_daily_batches to authenticated;
grant all on public.studio_accounts, public.studio_writers, public.studio_runs, public.studio_posts,
  public.studio_daily_batches, public.post_library_samples to service_role;

create or replace function public.studio_next_slot(p_schedule text, p_weekday smallint, p_time text,
  p_zone text, p_after timestamptz)
returns timestamptz
language plpgsql stable
set search_path = ''
as $$
declare
  v_local timestamp := p_after at time zone p_zone;
  v_day date := v_local::date;
  v_cand timestamp;
begin
  if p_schedule = 'onDemand' then return null; end if;
  if p_schedule = 'weekly' then
    v_day := v_day + ((p_weekday - (extract(isodow from v_day)::int - 1)) % 7 + 7) % 7;
  end if;
  v_cand := v_day + p_time::time;
  if v_cand <= v_local then
    v_cand := v_cand + case when p_schedule = 'weekly' then interval '7 days' else interval '1 day' end;
  end if;
  return v_cand at time zone p_zone;
end $$;

create or replace function public.studio_post_transition(p_user uuid, p_post uuid, p_target text)
returns public.studio_posts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_from text[];
  v_row public.studio_posts;
begin
  v_from := case p_target
    when 'used' then array['new', 'dismissed']
    when 'dismissed' then array['new', 'used']
    when 'drafted' then array['new', 'used', 'dismissed']
    when 'scheduled' then array['new', 'used', 'dismissed']
    when 'posted' then array['new', 'used', 'dismissed']
    else null end;
  if v_from is null then raise exception 'studio_invalid_target' using errcode = '22023'; end if;
  update public.studio_posts set status = p_target, status_at = now()
    where id = p_post and user_id = p_user and status = any(v_from)
    returning * into v_row;
  if found then return v_row; end if;
  if not exists (select 1 from public.studio_posts where id = p_post and user_id = p_user) then
    raise exception 'studio_post_not_found' using errcode = 'P0002';
  end if;
  raise exception 'studio_transition_conflict' using errcode = 'P0001';
end $$;

create or replace function public.studio_daily_claim(p_user uuid, p_day date, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_batch public.studio_daily_batches;
  v_run uuid;
  v_token uuid;
begin
  insert into public.studio_daily_batches (user_id, local_day, state) values (p_user, p_day, 'preparing')
    on conflict do nothing;
  select * into v_batch from public.studio_daily_batches where user_id = p_user and local_day = p_day for update;
  if v_batch.state = 'ready' then
    return jsonb_build_object('claimed', false, 'state', 'ready', 'attempts', v_batch.attempts);
  end if;
  if v_batch.state = 'preparing' and v_batch.lease_until > p_now then
    return jsonb_build_object('claimed', false, 'state', 'preparing', 'attempts', v_batch.attempts);
  end if;
  if v_batch.attempts >= 3 then
    update public.studio_daily_batches set state = 'failed', lease_until = null
      where user_id = p_user and local_day = p_day;
    update public.studio_runs set status = 'failed', error_code = 'attempts_exhausted', finished_at = p_now
      where id = v_batch.run_id and status = 'running';
    return jsonb_build_object('claimed', false, 'state', 'failed', 'attempts', v_batch.attempts);
  end if;
  update public.studio_runs set status = 'failed', error_code = 'lease_expired', finished_at = p_now
    where id = v_batch.run_id and status = 'running';
  insert into public.studio_runs (user_id, kind, status, posts_target, lease_until, started_at)
    values (p_user, 'daily', 'running', 4, p_now + interval '10 minutes', p_now)
    returning id, lease_token into v_run, v_token;
  update public.studio_daily_batches set state = 'preparing', attempts = attempts + 1,
      lease_until = p_now + interval '10 minutes', run_id = v_run
    where user_id = p_user and local_day = p_day;
  return jsonb_build_object('claimed', true, 'state', 'preparing', 'runId', v_run, 'leaseToken', v_token,
    'attempts', v_batch.attempts + 1);
end $$;

create or replace function public.studio_daily_commit(p_user uuid, p_workspace uuid, p_day date, p_run uuid,
  p_posts jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if jsonb_array_length(p_posts) <> 4 then raise exception 'studio_daily_size' using errcode = '22023'; end if;
  update public.studio_daily_batches set state = 'ready', lease_until = null
    where user_id = p_user and local_day = p_day and run_id = p_run and state = 'preparing';
  if not found then raise exception 'studio_claim_lost' using errcode = 'P0001'; end if;
  insert into public.studio_posts (user_id, workspace_id, run_id, about, about_label, shape, text, sample_id,
      batch_position, local_day)
    select p_user, p_workspace, p_run, e->>'about', e->>'about_label', e->>'shape', e->>'text',
      nullif(e->>'sample_id', '')::uuid, n::int, p_day
    from jsonb_array_elements(p_posts) with ordinality as t(e, n);
  update public.studio_runs set status = 'done', posts_done = 4, finished_at = now() where id = p_run;
end $$;

create or replace function public.studio_writer_claim_due(p_now timestamptz, p_limit int)
returns setof public.studio_runs
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.studio_runs;
  v_writer public.studio_writers;
  v_taken int := 0;
begin
  for v_run in
    select * from public.studio_runs
      where kind = 'writer' and status = 'running' and lease_until < p_now
      order by lease_until limit p_limit for update skip locked
  loop
    update public.studio_runs set lease_until = p_now + interval '10 minutes', lease_token = gen_random_uuid()
      where id = v_run.id
      returning * into v_run;
    v_taken := v_taken + 1;
    return next v_run;
  end loop;
  for v_writer in
    select * from public.studio_writers
      where active and deleted_at is null and next_run_at <= p_now
      order by next_run_at limit p_limit - v_taken for update skip locked
  loop
    update public.studio_writers set next_run_at = public.studio_next_slot(v_writer.schedule, v_writer.weekday,
        v_writer.time, v_writer.time_zone, p_now)
      where id = v_writer.id;
    if exists (select 1 from public.studio_runs where writer_id = v_writer.id and status = 'running') then
      continue;
    end if;
    insert into public.studio_runs (user_id, writer_id, kind, status, posts_target, lease_until, started_at)
      values (v_writer.user_id, v_writer.id, 'writer', 'running', v_writer.posts_per_run,
        p_now + interval '10 minutes', p_now)
      returning * into v_run;
    return next v_run;
  end loop;
  return;
end $$;

create or replace function public.studio_run_renew(p_run uuid, p_token uuid, p_now timestamptz)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.studio_runs set lease_until = p_now + interval '10 minutes'
    where id = p_run and status = 'running' and lease_token = p_token;
  return found;
end $$;

create or replace function public.studio_run_record_post(p_run uuid, p_token uuid, p_now timestamptz,
  p_credits int, p_post jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.studio_runs set lease_until = p_now + interval '10 minutes', posts_done = posts_done + 1,
      credits = credits + p_credits
    where id = p_run and status = 'running' and lease_token = p_token;
  if not found then return false; end if;
  insert into public.studio_posts (user_id, workspace_id, writer_id, run_id, sample_id, text, local_day)
    select r.user_id, w.workspace_id, r.writer_id, r.id, nullif(p_post->>'sample_id', '')::uuid,
      p_post->>'text', (p_post->>'local_day')::date
    from public.studio_runs r join public.studio_writers w on w.id = r.writer_id
    where r.id = p_run;
  if not found then raise exception 'studio_run_post_orphan' using errcode = 'P0001'; end if;
  return true;
end $$;

create or replace function public.studio_run_finish(p_run uuid, p_token uuid, p_now timestamptz,
  p_status text, p_error_code text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('done', 'failed') then raise exception 'studio_invalid_status' using errcode = '22023'; end if;
  update public.studio_runs set status = p_status, error_code = p_error_code, finished_at = p_now, lease_until = null
    where id = p_run and status = 'running' and lease_token = p_token;
  return found;
end $$;

create or replace function public.studio_first_run_claim(p_user uuid, p_workspace uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.studio_accounts (user_id, workspace_id, first_run_used) values (p_user, p_workspace, true)
    on conflict (user_id) do update set first_run_used = true where public.studio_accounts.first_run_used = false;
  return found;
end $$;

revoke all on function public.studio_next_slot(text, smallint, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.studio_post_transition(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.studio_daily_claim(uuid, date, timestamptz) from public, anon, authenticated;
revoke all on function public.studio_daily_commit(uuid, uuid, date, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.studio_writer_claim_due(timestamptz, int) from public, anon, authenticated;
revoke all on function public.studio_run_renew(uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.studio_run_record_post(uuid, uuid, timestamptz, int, jsonb) from public, anon, authenticated;
revoke all on function public.studio_run_finish(uuid, uuid, timestamptz, text, text) from public, anon, authenticated;
revoke all on function public.studio_first_run_claim(uuid, uuid) from public, anon, authenticated;
grant execute on function public.studio_next_slot(text, smallint, text, text, timestamptz) to service_role;
grant execute on function public.studio_post_transition(uuid, uuid, text) to service_role;
grant execute on function public.studio_daily_claim(uuid, date, timestamptz) to service_role;
grant execute on function public.studio_daily_commit(uuid, uuid, date, uuid, jsonb) to service_role;
grant execute on function public.studio_writer_claim_due(timestamptz, int) to service_role;
grant execute on function public.studio_run_renew(uuid, uuid, timestamptz) to service_role;
grant execute on function public.studio_run_record_post(uuid, uuid, timestamptz, int, jsonb) to service_role;
grant execute on function public.studio_run_finish(uuid, uuid, timestamptz, text, text) to service_role;
grant execute on function public.studio_first_run_claim(uuid, uuid) to service_role;
