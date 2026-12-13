
create table public.x_own_posts (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  post_id text not null check (post_id ~ '^[0-9]+$'),
  kind text not null check (kind in ('original','reply','quote')),
  created_at timestamptz not null,
  text text not null,
  text_complete boolean,
  quoted_post_id text,
  quoted_author_id text,
  in_reply_to_id text,
  in_reply_to_user_id text,
  conversation_id text,
  media_count integer not null default 0 check (media_count >= 0),
  url_entity_count integer not null default 0 check (url_entity_count >= 0),
  source text not null check (source in ('timeline','advanced_search')),
  first_seen_at timestamptz not null default clock_timestamp(),
  fetched_at timestamptz not null default clock_timestamp(),
  collector_version integer not null check (collector_version > 0),
  primary key (workspace_id, x_user_id, post_id),
  check (kind <> 'quote' or quoted_post_id is not null)
);
create index x_own_posts_recent
  on public.x_own_posts (workspace_id, x_user_id, created_at desc, post_id collate "C" desc);

create table public.x_own_post_corpus (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  corpus_version bigint not null default 0 check (corpus_version >= 0),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, x_user_id)
);

create table public.x_post_metric_snapshots (
  workspace_id uuid not null,
  x_user_id text not null,
  post_id text not null,
  run_id uuid not null,
  observed_at timestamptz not null default clock_timestamp(),
  views bigint check (views >= 0),
  likes bigint check (likes >= 0),
  replies bigint check (replies >= 0),
  reposts bigint check (reposts >= 0),
  quotes bigint check (quotes >= 0),
  bookmarks bigint check (bookmarks >= 0),
  source text not null check (source in ('timeline','advanced_search')),
  primary key (workspace_id, x_user_id, post_id, run_id),
  foreign key (workspace_id, x_user_id, post_id) references public.x_own_posts on delete cascade
);
create index x_post_metric_snapshots_latest
  on public.x_post_metric_snapshots (workspace_id, x_user_id, post_id, observed_at desc);
create index x_post_metric_snapshots_run on public.x_post_metric_snapshots (run_id);

create table public.x_profile_snapshots (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  run_id uuid not null,
  observed_at timestamptz not null default clock_timestamp(),
  followers bigint check (followers >= 0),
  following bigint check (following >= 0),
  statuses_count bigint check (statuses_count >= 0),
  name text not null default '',
  handle text not null default '',
  bio text not null default '',
  source text not null check (source in ('timeline_author','user_info')),
  primary key (workspace_id, x_user_id, run_id)
);
create index x_profile_snapshots_latest on public.x_profile_snapshots (workspace_id, x_user_id, observed_at desc);

create table public.x_collection_coverage (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  job text not null check (job in ('initial','window','range')),
  range_key text not null default '',
  range_from timestamptz,
  range_to timestamptz,
  status text not null default 'not_started'
    check (status in ('not_started','collecting','partial','complete','unavailable','suspended')),
  token uuid,
  deadline_at timestamptz,
  checkpoint jsonb not null default '{}',
  code text,
  handle text,
  covered_from timestamptz,
  covered_to timestamptz,
  covered_all boolean not null default false,
  last_success_at timestamptz,
  last_success_28_at timestamptz,
  last_success_token uuid,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, x_user_id, job, range_key),
  check ((job = 'range') = (range_key <> ''))
);

create table public.x_analytics_usage (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null,
  job text not null check (job in ('initial','window','range')),
  run_id uuid,
  op text not null,
  outcome text not null check (outcome in ('ok','failed')),
  http_status integer,
  rows_returned integer not null check (rows_returned >= 0),
  estimated_credits integer not null check (estimated_credits > 0),
  estimate_basis text not null check (estimate_basis in ('documented','pilot_observed','unknown')),
  basis_ref text not null,
  created_at timestamptz not null default clock_timestamp()
);
create index x_analytics_usage_scope on public.x_analytics_usage (workspace_id, x_user_id, created_at desc);

create table public.x_csv_imports (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity unique,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  social_account_id uuid references public.social_accounts(id) on delete set null,
  imported_by uuid references auth.users(id) on delete set null,
  imported_at timestamptz not null default clock_timestamp(),
  file_sha256 text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  row_count integer not null check (row_count > 0),
  date_from date not null,
  date_to date not null,
  changed_count integer not null check (changed_count >= 0),
  status text not null default 'applied' check (status in ('applied','undone')),
  undone_at timestamptz,
  unique (id, workspace_id, x_user_id),
  check (date_from <= date_to)
);
create index x_csv_imports_scope on public.x_csv_imports (workspace_id, x_user_id, seq desc);

create table public.x_account_daily_csv (
  workspace_id uuid not null,
  x_user_id text not null,
  file_date date not null,
  field text not null check (field in ('impressions','likes','engagements','bookmarks','shares',
    'new_follows','unfollows','replies','reposts','profile_visits','create_post','video_views','media_views')),
  value bigint not null check (value >= 0),
  partial boolean not null,
  import_id uuid not null,
  source_timezone text not null default 'unconfirmed' check (source_timezone = 'unconfirmed'),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, x_user_id, file_date, field),
  foreign key (import_id, workspace_id, x_user_id)
    references public.x_csv_imports (id, workspace_id, x_user_id) on delete cascade
);

create table public.x_account_daily_csv_versions (
  workspace_id uuid not null,
  x_user_id text not null,
  file_date date not null,
  field text not null,
  import_id uuid not null,
  prev_value bigint,
  prev_partial boolean,
  prev_import_id uuid,
  new_value bigint not null,
  new_partial boolean not null,
  primary key (workspace_id, x_user_id, file_date, field, import_id),
  foreign key (import_id, workspace_id, x_user_id)
    references public.x_csv_imports (id, workspace_id, x_user_id) on delete cascade,
  check ((prev_value is null) = (prev_partial is null))
);
create index x_account_daily_csv_versions_import on public.x_account_daily_csv_versions (import_id);

do $$
declare t text;
begin
  foreach t in array array['x_own_posts','x_own_post_corpus','x_post_metric_snapshots','x_profile_snapshots',
    'x_collection_coverage','x_analytics_usage','x_csv_imports','x_account_daily_csv','x_account_daily_csv_versions']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format(
      'create policy %I on public.%I for select to authenticated using (exists (select 1 from public.workspaces w where w.id = workspace_id and w.owner_id = auth.uid()))',
      t || '_owner_select', t);
  end loop;
end $$;

revoke update, delete, truncate on public.x_post_metric_snapshots, public.x_profile_snapshots,
  public.x_analytics_usage, public.x_account_daily_csv_versions from service_role;
grant select, insert on public.x_post_metric_snapshots, public.x_profile_snapshots,
  public.x_analytics_usage, public.x_account_daily_csv_versions to service_role;
grant select, insert, update, delete on public.x_own_posts, public.x_own_post_corpus, public.x_collection_coverage,
  public.x_csv_imports, public.x_account_daily_csv to service_role;

create function public.x_analytics_lease(
  p_workspace uuid, p_x text, p_job text, p_range_key text, p_action text,
  p_token uuid default null, p_data jsonb default '{}'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  r public.x_collection_coverage%rowtype;
  v_now timestamptz := clock_timestamp();
  v_fresh_after timestamptz := nullif(p_data->>'freshAfter','')::timestamptz;
  v_marker timestamptz;
  v_epoch timestamptz;
begin
  if p_job not in ('initial','window','range') then raise exception 'x_analytics_invalid_job'; end if;
  insert into public.x_collection_coverage (workspace_id, x_user_id, job, range_key, range_from, range_to)
    values (p_workspace, p_x, p_job, p_range_key,
      nullif(p_data->>'rangeFrom','')::timestamptz, nullif(p_data->>'rangeTo','')::timestamptz)
    on conflict do nothing;
  select * into r from public.x_collection_coverage
    where workspace_id = p_workspace and x_user_id = p_x and job = p_job and range_key = p_range_key for update;
  if p_action = 'claim' then
    if r.status = 'collecting' and r.deadline_at > v_now then
      return jsonb_build_object('claimed', false, 'busy', true);
    end if;
    if p_job = 'initial' and r.status = 'complete' then
      return jsonb_build_object('claimed', false, 'complete', true);
    end if;
    v_marker := case when p_job = 'window' and (p_data->'params'->>'days')::integer = 28
      then r.last_success_28_at else r.last_success_at end;
    if v_fresh_after is not null and v_marker is not null and v_marker > v_fresh_after then
      return jsonb_build_object('claimed', false, 'fresh', true, 'lastSuccessAt', v_marker);
    end if;
    v_epoch := nullif(r.checkpoint->>'epoch','')::timestamptz;
    update public.x_collection_coverage set
      status = 'collecting', token = gen_random_uuid(), code = null,
      deadline_at = v_now + greatest(1, least(800000, coalesce((p_data->>'leaseMs')::integer, 300000))) * interval '1 millisecond',
      checkpoint = case
        when r.status in ('collecting','partial','unavailable','suspended')
          and r.checkpoint->'params' = p_data->'params'
          and v_epoch is not null and (v_fresh_after is null or v_epoch >= v_fresh_after)
        then r.checkpoint
        else jsonb_build_object('params', p_data->'params', 'epoch', v_now, 'runId', gen_random_uuid()) end,
      handle = coalesce(nullif(p_data->>'handle',''), r.handle),
      updated_at = v_now
      where workspace_id = p_workspace and x_user_id = p_x and job = p_job and range_key = p_range_key
      returning * into r;
    return jsonb_build_object('claimed', true, 'token', r.token, 'checkpoint', r.checkpoint);
  elsif p_action = 'finish' then
    if r.status <> 'collecting' or r.token is distinct from p_token or r.deadline_at <= v_now then
      return jsonb_build_object('live', false);
    end if;
    if p_data->>'status' not in ('partial','complete','unavailable','suspended') then
      raise exception 'x_analytics_invalid_status';
    end if;
    v_epoch := (r.checkpoint->>'epoch')::timestamptz;
    if p_data->>'status' = 'complete' then
      update public.x_collection_coverage set
        status = 'complete', code = nullif(p_data->>'code',''), token = null, deadline_at = null, checkpoint = '{}'::jsonb,
        last_success_at = greatest(last_success_at, v_epoch),
        last_success_28_at = case when p_job = 'window' and (r.checkpoint->'params'->>'days')::integer = 28
          then greatest(last_success_28_at, v_epoch) else last_success_28_at end,
        last_success_token = p_token,
        covered_from = nullif(p_data->>'coveredFrom','')::timestamptz,
        covered_to = coalesce(nullif(p_data->>'coveredTo','')::timestamptz, v_epoch),
        covered_all = coalesce((p_data->>'coveredAll')::boolean, false),
        updated_at = v_now
        where workspace_id = p_workspace and x_user_id = p_x and job = p_job and range_key = p_range_key;
    else
      update public.x_collection_coverage set
        status = p_data->>'status', code = nullif(p_data->>'code',''), token = null, deadline_at = null, updated_at = v_now
        where workspace_id = p_workspace and x_user_id = p_x and job = p_job and range_key = p_range_key;
    end if;
    return jsonb_build_object('live', true, 'epoch', v_epoch);
  end if;
  raise exception 'x_analytics_invalid_action';
end $$;

create function public.x_analytics_ingest(
  p_workspace uuid, p_x text, p_job text, p_range_key text, p_token uuid,
  p_posts jsonb, p_profile jsonb, p_checkpoint jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.x_collection_coverage%rowtype; v_now timestamptz; v_changed integer; v_version bigint;
  v_stored integer; v_run uuid;
begin
  insert into public.x_own_post_corpus (workspace_id, x_user_id) values (p_workspace, p_x) on conflict do nothing;
  select corpus_version into v_version from public.x_own_post_corpus
    where workspace_id = p_workspace and x_user_id = p_x for update;
  select * into r from public.x_collection_coverage
    where workspace_id = p_workspace and x_user_id = p_x and job = p_job and range_key = p_range_key for update;
  v_now := clock_timestamp();
  if not found or r.status <> 'collecting' or r.token is distinct from p_token or r.deadline_at <= v_now then
    return jsonb_build_object('live', false);
  end if;
  v_run := (r.checkpoint->>'runId')::uuid;

  create temporary table if not exists pg_temp.x_incoming (
    post_id text primary key, kind text, created_at timestamptz, text text, text_complete boolean,
    quoted_post_id text, quoted_author_id text, in_reply_to_id text, in_reply_to_user_id text,
    conversation_id text, media_count integer, url_entity_count integer, source text,
    collector_version integer, metrics jsonb
  ) on commit delete rows; -- kept per session: dropping it would stale the cached plpgsql plans
  truncate pg_temp.x_incoming;
  insert into pg_temp.x_incoming
    select distinct on (e->>'postId') e->>'postId', e->>'kind', (e->>'createdAt')::timestamptz, e->>'text',
      (e->>'textComplete')::boolean, e->>'quotedPostId', e->>'quotedAuthorId', e->>'inReplyToId',
      e->>'inReplyToUserId', e->>'conversationId', coalesce((e->>'mediaCount')::integer, 0),
      coalesce((e->>'urlEntityCount')::integer, 0), e->>'source', (e->>'collectorVersion')::integer,
      coalesce(e->'metrics', '{}'::jsonb)
    from jsonb_array_elements(coalesce(p_posts, '[]'::jsonb)) e;

  select count(*) into v_changed from pg_temp.x_incoming i
    left join public.x_own_posts p on p.workspace_id = p_workspace and p.x_user_id = p_x and p.post_id = i.post_id
    where p.post_id is null
       or (p.kind, p.created_at, p.text, p.text_complete, p.quoted_post_id, p.quoted_author_id, p.in_reply_to_id,
           p.in_reply_to_user_id, p.conversation_id, p.media_count, p.url_entity_count, p.collector_version)
          is distinct from
          (i.kind, i.created_at, i.text, i.text_complete, i.quoted_post_id, i.quoted_author_id, i.in_reply_to_id,
           i.in_reply_to_user_id, i.conversation_id, i.media_count, i.url_entity_count, i.collector_version);

  insert into public.x_own_posts as p (workspace_id, x_user_id, post_id, kind, created_at, text, text_complete,
      quoted_post_id, quoted_author_id, in_reply_to_id, in_reply_to_user_id, conversation_id, media_count,
      url_entity_count, source, first_seen_at, fetched_at, collector_version)
    select p_workspace, p_x, i.post_id, i.kind, i.created_at, i.text, i.text_complete, i.quoted_post_id,
      i.quoted_author_id, i.in_reply_to_id, i.in_reply_to_user_id, i.conversation_id, i.media_count,
      i.url_entity_count, i.source, v_now, v_now, i.collector_version
    from pg_temp.x_incoming i
    on conflict (workspace_id, x_user_id, post_id) do update set
      kind = excluded.kind, created_at = excluded.created_at, text = excluded.text,
      text_complete = excluded.text_complete, quoted_post_id = excluded.quoted_post_id,
      quoted_author_id = excluded.quoted_author_id, in_reply_to_id = excluded.in_reply_to_id,
      in_reply_to_user_id = excluded.in_reply_to_user_id, conversation_id = excluded.conversation_id,
      media_count = excluded.media_count, url_entity_count = excluded.url_entity_count,
      fetched_at = excluded.fetched_at, collector_version = excluded.collector_version;

  insert into public.x_post_metric_snapshots (workspace_id, x_user_id, post_id, run_id, observed_at,
      views, likes, replies, reposts, quotes, bookmarks, source)
    select p_workspace, p_x, i.post_id, v_run, v_now,
      (i.metrics->>'views')::bigint, (i.metrics->>'likes')::bigint, (i.metrics->>'replies')::bigint,
      (i.metrics->>'reposts')::bigint, (i.metrics->>'quotes')::bigint, (i.metrics->>'bookmarks')::bigint, i.source
    from pg_temp.x_incoming i
    on conflict do nothing;

  if p_profile is not null and jsonb_typeof(p_profile) = 'object' then
    insert into public.x_profile_snapshots (workspace_id, x_user_id, run_id, observed_at, followers, following,
        statuses_count, name, handle, bio, source)
      values (p_workspace, p_x, v_run, v_now, (p_profile->>'followers')::bigint, (p_profile->>'following')::bigint,
        (p_profile->>'statusesCount')::bigint, coalesce(p_profile->>'name',''), coalesce(p_profile->>'handle',''),
        coalesce(p_profile->>'bio',''), p_profile->>'source')
      on conflict do nothing;
  end if;

  if v_changed > 0 then
    update public.x_own_post_corpus set corpus_version = corpus_version + 1, updated_at = v_now
      where workspace_id = p_workspace and x_user_id = p_x returning corpus_version into v_version;
  end if;
  select count(*) into v_stored from public.x_post_metric_snapshots
    where run_id = v_run and workspace_id = p_workspace and x_user_id = p_x;
  update public.x_collection_coverage set
      checkpoint = (coalesce(p_checkpoint, '{}'::jsonb) - 'params' - 'epoch' - 'runId' - 'runStored')
        || jsonb_build_object('params', r.checkpoint->'params', 'epoch', r.checkpoint->'epoch', 'runId', r.checkpoint->'runId',
          'runStored', v_stored),
      updated_at = v_now
    where workspace_id = p_workspace and x_user_id = p_x and job = p_job and range_key = p_range_key;
  return jsonb_build_object('live', true, 'changed', v_changed, 'runStored', v_stored,
    'corpusVersion', v_version,
    'remainingMs', floor(extract(epoch from (r.deadline_at - clock_timestamp())) * 1000));
end $$;

create function public.x_analytics_coverage(p_workspace uuid, p_x text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'status', case
      when c.status is null then 'not_started'
      when c.status = 'collecting' and c.deadline_at <= clock_timestamp() then 'partial'
      when c.status = 'suspended' then 'partial'
      else c.status end,
    'code', case when c.status = 'collecting' and c.deadline_at <= clock_timestamp() then 'lease_expired' else c.code end,
    'from', coalesce(c.covered_from, (c.checkpoint->>'windowStart')::timestamptz),
    'to', coalesce(c.covered_to, (c.checkpoint->>'epoch')::timestamptz),
    'storedCount', (select count(*) from public.x_own_posts p where p.workspace_id = p_workspace and p.x_user_id = p_x),
    'corpusVersion', coalesce((select corpus_version from public.x_own_post_corpus v
      where v.workspace_id = p_workspace and v.x_user_id = p_x), 0),
    'refreshedAt', (select max(last_success_at) from public.x_collection_coverage a
      where a.workspace_id = p_workspace and a.x_user_id = p_x))
  from (select 1) one
  left join public.x_collection_coverage c
    on c.workspace_id = p_workspace and c.x_user_id = p_x and c.job = 'initial' and c.range_key = '';
$$;

create function public.x_analytics_list_posts(
  p_workspace uuid, p_x text, p_kinds text[], p_since timestamptz, p_until timestamptz, p_limit integer,
  p_after_created timestamptz, p_after_post text
) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'posts', coalesce((select jsonb_agg(page.post order by page.created_at desc, page.post_id collate "C" desc) from (
      select p.created_at, p.post_id, jsonb_build_object(
        'postId', p.post_id, 'kind', p.kind, 'createdAt', p.created_at, 'text', p.text, 'textComplete', p.text_complete,
        'quotedPostId', p.quoted_post_id, 'quotedAuthorId', p.quoted_author_id, 'inReplyToId', p.in_reply_to_id,
        'inReplyToUserId', p.in_reply_to_user_id, 'conversationId', p.conversation_id, 'mediaCount', p.media_count,
        'urlEntityCount', p.url_entity_count, 'source', p.source, 'firstSeenAt', p.first_seen_at,
        'fetchedAt', p.fetched_at, 'collectorVersion', p.collector_version,
        'latest', case when s.post_id is null then null else jsonb_build_object(
          'views', s.views, 'likes', s.likes, 'replies', s.replies, 'reposts', s.reposts, 'quotes', s.quotes,
          'bookmarks', s.bookmarks, 'observedAt', s.observed_at) end) as post
      from public.x_own_posts p
      left join lateral (
        select * from public.x_post_metric_snapshots m
        where m.workspace_id = p.workspace_id and m.x_user_id = p.x_user_id and m.post_id = p.post_id
        order by m.observed_at desc, m.run_id limit 1
      ) s on true
      where p.workspace_id = p_workspace and p.x_user_id = p_x
        and (p_kinds is null or p.kind = any (p_kinds))
        and (p_since is null or p.created_at >= p_since)
        and (p_until is null or p.created_at < p_until)
        and (p_after_created is null
          or p.created_at < p_after_created
          or (p.created_at = p_after_created and p.post_id collate "C" < p_after_post collate "C"))
      order by p.created_at desc, p.post_id collate "C" desc
      limit greatest(1, least(coalesce(p_limit, 100), 101))
    ) page), '[]'::jsonb),
    'coverage', public.x_analytics_coverage(p_workspace, p_x));
$$;

create function public.x_analytics_freshness(p_workspace uuid, p_x text, p_job text, p_range_key text, p_days integer)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'lastSuccessAt', case when p_days = 28 then c.last_success_28_at else c.last_success_at end,
    'leaseLive', coalesce(c.status = 'collecting' and c.deadline_at > clock_timestamp(), false),
    'cursorSaved', coalesce(nullif(c.checkpoint->>'cursor', '') is not null, false))
  from (select 1) one
  left join public.x_collection_coverage c
    on c.workspace_id = p_workspace and c.x_user_id = p_x and c.job = p_job and c.range_key = p_range_key;
$$;

create function public.x_analytics_day_post_counts(p_workspace uuid, p_x text, p_dates date[])
returns table (day date, complete boolean, posts integer)
language sql stable security definer set search_path = '' as $$
  select d.day,
    exists (select 1 from public.x_collection_coverage c
      where c.workspace_id = p_workspace and c.x_user_id = p_x and c.last_success_at is not null
        and c.covered_to >= ((d.day + 1)::timestamp at time zone 'UTC')
        and (c.covered_all or c.covered_from <= (d.day::timestamp at time zone 'UTC'))),
    (select count(*)::integer from public.x_own_posts p
      where p.workspace_id = p_workspace and p.x_user_id = p_x
        and p.created_at >= (d.day::timestamp at time zone 'UTC')
        and p.created_at < ((d.day + 1)::timestamp at time zone 'UTC'))
  from unnest(p_dates) as d(day);
$$;

create function public.x_csv_apply(
  p_workspace uuid, p_x text, p_social_account uuid, p_user uuid, p_sha text, p_rows jsonb,
  p_timezone text, p_dry_run boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_today_utc date := (clock_timestamp() at time zone 'UTC')::date;
  v_partial_from date;
  v_same uuid; v_import uuid; v_changed integer; v_cells jsonb; v_from date; v_to date; v_rows integer;
begin
  perform 1 from public.social_accounts a
    where a.id = p_social_account and a.workspace_id = p_workspace and a.platform = 'x'
      and a.disconnected_at is null and a.meta->>'xUserId' = p_x;
  if not found then raise exception 'x_csv_account_not_in_workspace'; end if;
  perform pg_advisory_xact_lock(hashtextextended('x_csv:' || p_workspace::text || ':' || p_x, 0));

  v_partial_from := v_today_utc;
  if p_timezone is not null and exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone) then
    v_partial_from := least(v_today_utc, (clock_timestamp() at time zone p_timezone)::date);
  end if;

  create temporary table if not exists pg_temp.x_csv_cells (
    file_date date, field text, value bigint, partial boolean,
    old_value bigint, old_partial boolean, old_import uuid, outcome text,
    primary key (file_date, field)
  ) on commit delete rows; -- kept per session: dropping it would stale the cached plpgsql plans
  truncate pg_temp.x_csv_cells;
  insert into pg_temp.x_csv_cells (file_date, field, value, partial)
    select (r->>'date')::date, f.key, (f.value #>> '{}')::bigint, (r->>'date')::date >= v_partial_from
    from jsonb_array_elements(p_rows) r, jsonb_each(r->'values') f;
  if exists (select 1 from pg_temp.x_csv_cells where value < 0 or field not in ('impressions','likes',
      'engagements','bookmarks','shares','new_follows','unfollows','replies','reposts','profile_visits',
      'create_post','video_views','media_views')) then
    raise exception 'x_csv_invalid_cells';
  end if;
  select count(distinct file_date), min(file_date), max(file_date) into v_rows, v_from, v_to from pg_temp.x_csv_cells;
  if v_rows = 0 then raise exception 'x_csv_empty'; end if;

  update pg_temp.x_csv_cells c set old_value = d.value, old_partial = d.partial, old_import = d.import_id
    from public.x_account_daily_csv d
    where d.workspace_id = p_workspace and d.x_user_id = p_x and d.file_date = c.file_date and d.field = c.field;
  update pg_temp.x_csv_cells set outcome = case
    when old_value is null then 'new'
    when old_value = value and old_partial = partial then 'same'
    when not old_partial and partial then 'kept'
    else 'update' end
    where outcome is null; -- pg_safeupdate refuses an UPDATE without WHERE under PostgREST

  select id into v_same from public.x_csv_imports
    where workspace_id = p_workspace and x_user_id = p_x and file_sha256 = p_sha and status = 'applied'
    order by seq desc limit 1;
  select count(*) into v_changed from pg_temp.x_csv_cells where outcome in ('new','update');
  select coalesce(jsonb_agg(jsonb_build_object('date', file_date, 'field', field, 'value', value, 'partial', partial,
      'previous', old_value, 'previousPartial', old_partial, 'outcome', outcome) order by file_date, field), '[]'::jsonb)
    into v_cells from pg_temp.x_csv_cells;

  if p_dry_run or v_same is not null or v_changed = 0 then
    return jsonb_build_object('applied', false, 'noop', v_same is not null or v_changed = 0, 'sameFile', v_same is not null,
      'importId', v_same, 'partialFrom', v_partial_from, 'changed', v_changed, 'cells', v_cells);
  end if;

  insert into public.x_csv_imports (workspace_id, x_user_id, social_account_id, imported_by, imported_at,
      file_sha256, row_count, date_from, date_to, changed_count)
    values (p_workspace, p_x, p_social_account, p_user, v_now, p_sha, v_rows, v_from, v_to, v_changed)
    returning id into v_import;
  insert into public.x_account_daily_csv_versions (workspace_id, x_user_id, file_date, field, import_id,
      prev_value, prev_partial, prev_import_id, new_value, new_partial)
    select p_workspace, p_x, file_date, field, v_import, old_value, old_partial, old_import, value, partial
    from pg_temp.x_csv_cells where outcome in ('new','update');
  insert into public.x_account_daily_csv as d (workspace_id, x_user_id, file_date, field, value, partial, import_id, updated_at)
    select p_workspace, p_x, file_date, field, value, partial, v_import, v_now
    from pg_temp.x_csv_cells where outcome in ('new','update')
    on conflict (workspace_id, x_user_id, file_date, field) do update set
      value = excluded.value, partial = excluded.partial, import_id = excluded.import_id, updated_at = excluded.updated_at;
  return jsonb_build_object('applied', true, 'noop', false, 'sameFile', false, 'importId', v_import,
    'partialFrom', v_partial_from, 'changed', v_changed, 'cells', v_cells);
end $$;

create function public.x_csv_undo(p_workspace uuid, p_x text, p_import uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare i public.x_csv_imports%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended('x_csv:' || p_workspace::text || ':' || p_x, 0));
  if p_import is null then
    select * into i from public.x_csv_imports
      where workspace_id = p_workspace and x_user_id = p_x and status = 'applied' order by seq desc limit 1 for update;
    if not found then return jsonb_build_object('status', 'none', 'importId', null); end if;
  else
    select * into i from public.x_csv_imports
      where id = p_import and workspace_id = p_workspace and x_user_id = p_x for update;
    if not found then raise exception 'x_csv_import_not_found'; end if;
    if i.status = 'undone' then return jsonb_build_object('status', 'noop', 'importId', i.id); end if;
  end if;
  if exists (
    select 1 from public.x_account_daily_csv_versions mine
    join public.x_account_daily_csv_versions later
      on later.workspace_id = mine.workspace_id and later.x_user_id = mine.x_user_id
     and later.file_date = mine.file_date and later.field = mine.field and later.import_id <> mine.import_id
    join public.x_csv_imports li on li.id = later.import_id
    where mine.import_id = i.id and li.status = 'applied' and li.seq > i.seq
      and li.workspace_id = p_workspace and li.x_user_id = p_x
  ) then
    return jsonb_build_object('status', 'blocked', 'importId', i.id);
  end if;
  delete from public.x_account_daily_csv d
    using public.x_account_daily_csv_versions v
    where v.import_id = i.id and v.prev_value is null
      and d.workspace_id = v.workspace_id and d.x_user_id = v.x_user_id and d.file_date = v.file_date and d.field = v.field;
  update public.x_account_daily_csv d set value = v.prev_value, partial = v.prev_partial,
      import_id = v.prev_import_id, updated_at = clock_timestamp()
    from public.x_account_daily_csv_versions v
    where v.import_id = i.id and v.prev_value is not null
      and d.workspace_id = v.workspace_id and d.x_user_id = v.x_user_id and d.file_date = v.file_date and d.field = v.field;
  update public.x_csv_imports set status = 'undone', undone_at = clock_timestamp() where id = i.id;
  return jsonb_build_object('status', 'undone', 'importId', i.id);
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.x_analytics_lease(uuid,text,text,text,text,uuid,jsonb)',
    'public.x_analytics_ingest(uuid,text,text,text,uuid,jsonb,jsonb,jsonb)',
    'public.x_analytics_coverage(uuid,text)',
    'public.x_analytics_list_posts(uuid,text,text[],timestamptz,timestamptz,integer,timestamptz,text)',
    'public.x_analytics_freshness(uuid,text,text,text,integer)',
    'public.x_analytics_day_post_counts(uuid,text,date[])',
    'public.x_csv_apply(uuid,text,uuid,uuid,text,jsonb,text,boolean)',
    'public.x_csv_undo(uuid,text,uuid)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
