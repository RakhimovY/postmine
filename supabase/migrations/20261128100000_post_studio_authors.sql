
alter table public.studio_writers drop constraint studio_writers_about_check;
alter table public.studio_writers add constraint studio_writers_about_check
  check (about in ('profile', 'product', 'topic', 'authors'));
alter table public.studio_writers add column authors jsonb;
alter table public.studio_writers add constraint studio_writers_authors_kind_check
  check ((about = 'authors') = (authors is not null));
alter table public.studio_writers add constraint studio_writers_authors_size_check
  check (authors is null or (jsonb_typeof(authors) = 'array' and jsonb_array_length(authors) between 1 and 5));

alter table public.studio_runs add column authors_refreshed text[] not null default '{}';
alter table public.studio_runs add column author_skips jsonb not null default '[]';

create table public.studio_author_posts (
  id              uuid        primary key default gen_random_uuid(),
  writer_id       uuid        not null references public.studio_writers (id) on delete cascade,
  author_id       text        not null,
  post_id         text        not null,
  text            text        not null,
  views           int,
  likes           int,
  posted_at       timestamptz not null,
  is_thread       boolean     not null default false,
  fetched_at      timestamptz not null default now(),
  rejected_at     timestamptz,
  used_at         timestamptz,
  used_by_post_id uuid        references public.studio_posts (id) on delete set null,
  unique (writer_id, post_id)
);
create index studio_author_posts_fetched on public.studio_author_posts (fetched_at);

alter table public.studio_author_posts enable row level security;
create policy studio_author_posts_select on public.studio_author_posts for select
  using (exists (select 1 from public.studio_writers w where w.id = writer_id
    and w.workspace_id in (select private.user_workspace_ids())));
revoke all on public.studio_author_posts from anon;
revoke insert, update, delete, truncate on public.studio_author_posts from authenticated;
grant select on public.studio_author_posts to authenticated;
grant all on public.studio_author_posts to service_role;

create or replace function public.studio_run_record_post(p_run uuid, p_token uuid, p_now timestamptz,
  p_credits int, p_post jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source text := nullif(p_post->>'source_post_id', '');
  v_writer uuid;
  v_post uuid;
begin
  select writer_id into v_writer from public.studio_runs
    where id = p_run and status = 'running' and lease_token = p_token for update;
  if not found then return false; end if;
  if v_source is not null and not exists (select 1 from public.studio_author_posts
      where writer_id = v_writer and post_id = v_source and used_at is null and rejected_at is null) then
    return false;
  end if;
  update public.studio_runs set lease_until = p_now + interval '10 minutes', posts_done = posts_done + 1,
      credits = credits + p_credits
    where id = p_run;
  insert into public.studio_posts (user_id, workspace_id, writer_id, run_id, sample_id, text, local_day)
    select r.user_id, w.workspace_id, r.writer_id, r.id, nullif(p_post->>'sample_id', '')::uuid,
      p_post->>'text', (p_post->>'local_day')::date
    from public.studio_runs r join public.studio_writers w on w.id = r.writer_id
    where r.id = p_run
    returning id into v_post;
  if v_post is null then raise exception 'studio_run_post_orphan' using errcode = 'P0001'; end if;
  if v_source is not null then
    update public.studio_author_posts set used_at = p_now, used_by_post_id = v_post
      where writer_id = v_writer and post_id = v_source;
  end if;
  return true;
end $$;

drop function public.studio_run_finish(uuid, uuid, timestamptz, text, text);
create function public.studio_run_finish(p_run uuid, p_token uuid, p_now timestamptz,
  p_status text, p_error_code text, p_skips jsonb default null)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('done', 'failed') then raise exception 'studio_invalid_status' using errcode = '22023'; end if;
  update public.studio_runs set status = p_status, error_code = p_error_code, finished_at = p_now, lease_until = null,
      author_skips = coalesce(p_skips, author_skips)
    where id = p_run and status = 'running' and lease_token = p_token;
  if found and p_status = 'failed' then
    update public.studio_daily_batches set state = 'failed', lease_until = null
      where run_id = p_run and state = 'preparing';
  end if;
  return found;
end $$;

create or replace function public.studio_run_record_author(p_run uuid, p_token uuid, p_now timestamptz,
  p_author jsonb, p_posts jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_writer uuid;
  v_author text := p_author->>'userId';
begin
  select writer_id into v_writer from public.studio_runs
    where id = p_run and status = 'running' and lease_token = p_token for update;
  if not found then return false; end if;
  update public.studio_runs set lease_until = p_now + interval '10 minutes',
      authors_refreshed = case when v_author = any(authors_refreshed) then authors_refreshed
        else array_append(authors_refreshed, v_author) end
    where id = p_run;
  update public.studio_writers set authors = (select jsonb_agg(case when e->>'userId' = v_author then e || p_author
      else e end) from jsonb_array_elements(authors) as e)
    where id = v_writer and authors is not null;
  insert into public.studio_author_posts (writer_id, author_id, post_id, text, views, likes, posted_at, is_thread, fetched_at)
    select v_writer, v_author, t.post_id, t.text, t.views, t.likes, t.posted_at, t.is_thread, p_now
    from jsonb_to_recordset(p_posts) as t(post_id text, text text, views int, likes int, posted_at timestamptz, is_thread boolean)
    on conflict (writer_id, post_id) do nothing;
  return true;
end $$;

revoke all on function public.studio_run_finish(uuid, uuid, timestamptz, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.studio_run_record_author(uuid, uuid, timestamptz, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.studio_run_finish(uuid, uuid, timestamptz, text, text, jsonb) to service_role;
grant execute on function public.studio_run_record_author(uuid, uuid, timestamptz, jsonb, jsonb) to service_role;
