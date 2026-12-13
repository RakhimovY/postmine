
create table private.time_zone_names (name text primary key);

create function private.refresh_time_zone_names() returns void
language sql security definer set search_path = '' as $$
  insert into private.time_zone_names (name)
    select name from pg_catalog.pg_timezone_names
  on conflict do nothing;
$$;

select private.refresh_time_zone_names();

create function private.is_time_zone(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_name is not null and exists (select 1 from private.time_zone_names t where t.name = p_name);
$$;

revoke all on table private.time_zone_names from public, anon, authenticated, service_role;
revoke all on function private.refresh_time_zone_names() from public, anon, authenticated, service_role;
revoke all on function private.is_time_zone(text) from public, anon, authenticated, service_role;

create or replace function private.validate_queue_schedule(p_rows jsonb, p_time_zone text)
returns void language plpgsql stable set search_path = '' as $$
declare v_row jsonb;
begin
  if not private.is_time_zone(p_time_zone)
    then raise exception 'schedule_invalid_timezone'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'schedule_invalid_rows'; end if;
  for v_row in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(v_row) is distinct from 'object' or v_row - array['time','days'] <> '{}'::jsonb
      or jsonb_typeof(v_row->'time') is distinct from 'string'
      or (v_row->>'time') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      then raise exception 'schedule_invalid_time'; end if;
    if jsonb_typeof(v_row->'days') is distinct from 'array' then raise exception 'schedule_invalid_days'; end if;
    if jsonb_array_length(v_row->'days') <> 7 or exists (
      select 1 from jsonb_array_elements(v_row->'days') where jsonb_typeof(value) <> 'boolean'
    ) then raise exception 'schedule_invalid_days'; end if;
  end loop;
  if exists (select 1 from jsonb_array_elements(p_rows) group by value->>'time' having count(*) > 1)
    then raise exception 'schedule_duplicate_time'; end if;
  if exists (
    with minutes as (
      select (d.ordinality - 1) * 1440 + split_part(r.value->>'time', ':', 1)::integer * 60
        + split_part(r.value->>'time', ':', 2)::integer as minute
      from jsonb_array_elements(p_rows) r cross join lateral jsonb_array_elements(r.value->'days') with ordinality d
      where d.value = 'true'::jsonb
    ), gaps as (
      select minute, coalesce(lead(minute) over (order by minute), min(minute) over () + 10080) as next from minutes
    ) select 1 from gaps where next - minute < 30
  ) then raise exception 'schedule_gap'; end if;
end;
$$;

create or replace function public.x_csv_apply(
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
  if p_timezone is not null and private.is_time_zone(p_timezone) then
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

create or replace function public.x_analytics_view_context(p_workspace uuid, p_x text, p_as_of timestamptz default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_tz text := 'UTC'; v_raw text; v_now timestamptz := coalesce(p_as_of, now()); v_coverage jsonb;
begin
  select timezone into v_raw from public.workspaces where id = p_workspace;
  if private.is_time_zone(v_raw) then v_tz := v_raw; end if;
  v_coverage := public.x_analytics_coverage(p_workspace, p_x);
  return jsonb_build_object('asOf', v_now, 'today', (v_now at time zone v_tz)::date, 'timezone', v_tz,
    'historyStart', (select min(d) from (values
      (((v_coverage->>'from')::timestamptz at time zone v_tz)::date),
      ((select min(file_date) from public.x_account_daily_csv where workspace_id = p_workspace and x_user_id = p_x))) dates(d)),
    'csvDates', coalesce((select jsonb_agg(d.file_date order by d.file_date) from
      (select distinct file_date from public.x_account_daily_csv where workspace_id = p_workspace and x_user_id = p_x) d), '[]'::jsonb),
    'coverage', v_coverage,
    'dataStamp', (select concat_ws(':', v_coverage->>'corpusVersion', count(*)::text,
      coalesce(floor(extract(epoch from max(observed_at))*1000000)::bigint::text,'-'))
      from public.x_post_metric_snapshots where workspace_id = p_workspace and x_user_id = p_x));
end $$;

create or replace function public.x_analytics_period_read(
  p_workspace uuid, p_x text, p_days integer, p_from date, p_to date, p_parts text[], p_as_of timestamptz, p_time_zone text default null
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_tz_raw text;
  v_as_of timestamptz;
  v_day_start timestamptz;
  v_day_end timestamptz;
  v_prev_day_start timestamptz;
  v_tz text := 'UTC';
  v_tz_source text := 'default';
  v_today date;
  v_from date;
  v_to date;
  v_prev_from date;
  v_prev_start timestamptz;
  v_start timestamptz;
  v_end timestamptz;
  v_day date;
  v_streak integer := 0;
  v_streak_end date;
  v_at_least boolean := false;
begin
  select w.timezone into v_tz_raw from public.workspaces w where w.id = p_workspace;
  if v_tz_raw is not null and private.is_time_zone(v_tz_raw) then
    v_tz := v_tz_raw;
    v_tz_source := 'workspace';
  end if;
  if p_time_zone is not null then
    if not private.is_time_zone(p_time_zone) then
      raise exception 'x_analytics_invalid_query';
    end if;
    v_tz := p_time_zone;
    v_tz_source := 'request';
  end if;
  v_today := (now() at time zone v_tz)::date;
  if p_days is not null then
    if p_days < 1 or p_from is not null or p_to is not null then raise exception 'x_analytics_invalid_period'; end if;
    v_as_of := coalesce(p_as_of, now());
    v_end := v_as_of;
    v_start := v_as_of - make_interval(hours => 24 * p_days);
    v_prev_start := v_as_of - make_interval(hours => 48 * p_days);
    v_from := (v_start at time zone v_tz)::date;
    v_to := ((v_end - interval '1 microsecond') at time zone v_tz)::date;
    v_prev_from := (v_prev_start at time zone v_tz)::date;
  else
    if p_from is null or p_to is null or p_from > p_to or p_as_of is not null then raise exception 'x_analytics_invalid_period'; end if;
    v_from := p_from;
    v_to := p_to;
    v_prev_from := v_from - (v_to - v_from + 1);
    v_prev_start := v_prev_from::timestamp at time zone v_tz;
    v_start := v_from::timestamp at time zone v_tz;
    v_end := (v_to + 1)::timestamp at time zone v_tz;
  end if;
  v_prev_day_start := v_prev_from::timestamp at time zone v_tz;
  v_day_start := v_from::timestamp at time zone v_tz;
  v_day_end := (v_to + 1)::timestamp at time zone v_tz;

  if 'streak' = any (p_parts) then
    v_day := v_today;
    if not exists (select 1 from public.x_own_posts p where p.workspace_id = p_workspace and p.x_user_id = p_x
        and p.created_at >= v_day::timestamp at time zone v_tz and p.created_at < (v_day + 1)::timestamp at time zone v_tz) then
      v_day := v_today - 1;
    end if;
    loop
      if not exists (select 1 from public.x_own_posts p where p.workspace_id = p_workspace and p.x_user_id = p_x
          and p.created_at >= v_day::timestamp at time zone v_tz and p.created_at < (v_day + 1)::timestamp at time zone v_tz) then
        v_at_least := v_streak > 0 and not (
          exists (select 1 from public.x_collection_coverage c
            where c.workspace_id = p_workspace and c.x_user_id = p_x and c.last_success_at is not null
              and (c.covered_all or c.covered_from <= v_day::timestamp at time zone v_tz)
              and c.covered_to > v_day::timestamp at time zone v_tz)
          and not exists (select 1 from public.x_collection_coverage r
            where r.workspace_id = p_workspace and r.x_user_id = p_x and r.last_success_at is not null
              and r.covered_to >= v_day::timestamp at time zone v_tz
              and r.covered_to < (v_day + 1)::timestamp at time zone v_tz
              and not exists (select 1 from public.x_collection_coverage c
                where c.workspace_id = p_workspace and c.x_user_id = p_x and c.last_success_at is not null
                  and (c.covered_all or c.covered_from <= r.covered_to) and c.covered_to > r.covered_to)));
        exit;
      end if;
      v_streak := v_streak + 1;
      v_streak_end := coalesce(v_streak_end, v_day);
      v_day := v_day - 1;
    end loop;
  end if;

  return jsonb_build_object(
    'timezone', v_tz,
    'timezoneSource', v_tz_source,
    'now', now(),
    'today', v_today,
    'from', v_from,
    'to', v_to,
    'prevFrom', v_prev_from,
    'asOf', v_as_of,
    'start', v_start,
    'end', v_end,
    'prevStart', v_prev_start,
    'days', (select jsonb_agg(jsonb_build_object('day', g.d::date, 'start', g.d at time zone v_tz) order by g.d)
      from generate_series(v_prev_from::timestamp, (v_to + 1)::timestamp, interval '1 day') g(d)),
    'corpusVersion', coalesce((select v.corpus_version from public.x_own_post_corpus v
      where v.workspace_id = p_workspace and v.x_user_id = p_x), 0),
    'refreshedAt', (select max(c.last_success_at) from public.x_collection_coverage c
      where c.workspace_id = p_workspace and c.x_user_id = p_x),
    'covered', coalesce((select jsonb_agg(jsonb_build_object('from', c.covered_from, 'to', c.covered_to, 'all', c.covered_all))
      from public.x_collection_coverage c
      where c.workspace_id = p_workspace and c.x_user_id = p_x and c.last_success_at is not null and c.covered_to is not null), '[]'::jsonb),
    'posts', case when 'posts' = any (p_parts) then coalesce((select jsonb_agg(jsonb_build_object(
        'postId', p.post_id, 'kind', p.kind, 'createdAt', p.created_at, 'text', p.text, 'textComplete', p.text_complete,
        'quotedPostId', p.quoted_post_id, 'quotedAuthorId', p.quoted_author_id, 'inReplyToId', p.in_reply_to_id,
        'inReplyToUserId', p.in_reply_to_user_id, 'conversationId', p.conversation_id, 'mediaCount', p.media_count,
        'urlEntityCount', p.url_entity_count, 'source', p.source, 'firstSeenAt', p.first_seen_at,
        'fetchedAt', p.fetched_at, 'collectorVersion', p.collector_version,
        'latest', case when s.post_id is null then null else jsonb_build_object(
          'views', s.views, 'likes', s.likes, 'replies', s.replies, 'reposts', s.reposts, 'quotes', s.quotes,
          'bookmarks', s.bookmarks, 'observedAt', s.observed_at) end)
        order by p.created_at desc, p.post_id collate "C" desc)
      from public.x_own_posts p
      left join lateral (
        select * from public.x_post_metric_snapshots m
        where m.workspace_id = p.workspace_id and m.x_user_id = p.x_user_id and m.post_id = p.post_id
        order by m.observed_at desc, m.run_id limit 1
      ) s on true
      where p.workspace_id = p_workspace and p.x_user_id = p_x
        and p.created_at >= v_prev_day_start and p.created_at < v_day_end), '[]'::jsonb) end,
    'latestFollowers', case when 'profiles' = any (p_parts) then (select jsonb_build_object('observedAt', ps.observed_at, 'followers', ps.followers)
      from public.x_profile_snapshots ps
      where ps.workspace_id = p_workspace and ps.x_user_id = p_x
      order by ps.observed_at desc, ps.run_id desc limit 1) end,
    'profiles', case when 'profiles' = any (p_parts) then coalesce((select jsonb_agg(jsonb_build_object('observedAt', ps.observed_at, 'followers', ps.followers)
        order by ps.observed_at, ps.run_id)
      from public.x_profile_snapshots ps
      where ps.workspace_id = p_workspace and ps.x_user_id = p_x
        and ps.observed_at <= v_day_end
        and ps.observed_at >= coalesce((select max(b.observed_at) from public.x_profile_snapshots b
          where b.workspace_id = p_workspace and b.x_user_id = p_x and b.observed_at <= v_prev_day_start),
          '-infinity'::timestamptz)), '[]'::jsonb) end,
    'deltas', case when 'deltas' = any (p_parts) then coalesce((select jsonb_agg(jsonb_build_object(
        'postId', x.post_id, 'runId', x.run_id, 'observedAt', x.observed_at, 'counters', x.counters,
        'prevRunId', x.prev_run_id, 'prevObservedAt', x.prev_observed_at, 'prevCounters', x.prev_counters)
        order by x.observed_at, x.post_id)
      from (
        select m.post_id, m.run_id, m.observed_at,
          jsonb_build_object('views', m.views, 'likes', m.likes, 'replies', m.replies, 'reposts', m.reposts,
            'quotes', m.quotes, 'bookmarks', m.bookmarks) as counters,
          lag(m.run_id) over w as prev_run_id,
          lag(m.observed_at) over w as prev_observed_at,
          lag(jsonb_build_object('views', m.views, 'likes', m.likes, 'replies', m.replies, 'reposts', m.reposts,
            'quotes', m.quotes, 'bookmarks', m.bookmarks)) over w as prev_counters
        from public.x_post_metric_snapshots m
        where m.workspace_id = p_workspace and m.x_user_id = p_x and m.observed_at <= v_day_end
        window w as (partition by m.post_id order by m.observed_at, m.run_id)
      ) x
      where x.prev_observed_at is not null and x.observed_at >= v_day_start), '[]'::jsonb) end,
    'csv', case when 'csv' = any (p_parts) then coalesce((select jsonb_agg(jsonb_build_object(
        'date', d.file_date, 'field', d.field, 'value', d.value, 'partial', d.partial) order by d.file_date, d.field)
      from public.x_account_daily_csv d
      where d.workspace_id = p_workspace and d.x_user_id = p_x and d.file_date between v_from and v_to), '[]'::jsonb) end,
    'streak', case when 'streak' = any (p_parts) then
      jsonb_build_object('days', v_streak, 'endsOn', v_streak_end, 'atLeast', v_at_least) end
  );
end $$;

create or replace function public.confirm_composer_batch_schedule(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_group_id uuid,
  p_action_id text, p_proposals jsonb, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_account public.social_accounts%rowtype;
  v_slot public.composer_batch_slots%rowtype;
  v_post public.posts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_proposal jsonb;
  v_other jsonb;
  v_slot_id uuid;
  v_post_id uuid;
  v_instant timestamptz;
  v_time_zone text;
  v_gap integer := private.batch_schedule_gap_seconds();
  v_post_ids uuid[] := '{}';
  v_expected uuid[];
  v_payload_slots uuid[];
  v_blocking public.composer_batch_slots%rowtype;
  v_mismatch uuid;
  v_index integer;
  v_project_url text;
  v_link jsonb;
  v_intent jsonb;
  v_assets jsonb;
  v_public_assets jsonb;
  v_payload jsonb;
  v_content text;
  v_plan_id uuid;
  v_scheduled jsonb := '[]'::jsonb;
  v_result jsonb;
begin
  if not exists (
    select 1 from public.workspace_members
     where workspace_id = p_workspace_id and user_id = p_user_id
  ) then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

  if not exists (
    select 1 from public.composer_batch_collections
     where id = p_group_id and user_id = p_user_id and workspace_id = p_workspace_id
       and project_id = p_project_id
  ) then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

  if p_proposals is null or jsonb_typeof(p_proposals) <> 'array' or jsonb_array_length(p_proposals) = 0 then
    perform private.batch_schedule_reject('conflict', null, null);
  end if;

  v_request_digest := md5(jsonb_build_object(
    'operation', 'batchConfirm', 'projectId', p_project_id, 'groupId', p_group_id,
    'proposals', p_proposals
  )::text);
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_action_id, 0));
  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then
      perform private.batch_schedule_reject('conflict', (p_proposals->0->>'slotId')::uuid, null);
    end if;
    return v_action.result;
  end if;

  select * into v_account from public.social_accounts
   where workspace_id = p_workspace_id and platform = 'x' and disconnected_at is null
     and status <> 'expired'
   order by created_at limit 1;
  if not found then raise exception 'schedule_account_not_ready'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_account.id::text, 0));

  select * into v_blocking from public.composer_batch_slots
   where collection_id = p_group_id and generation_status in ('pending', 'writing', 'failed')
   order by ordinal limit 1;
  if found then
    perform private.batch_schedule_reject('not_eligible', v_blocking.id, jsonb_build_object(
      'reason', case when v_blocking.generation_status = 'failed'
        then 'generation_failed' else 'generation_pending' end));
  end if;

  select coalesce(array_agg(s.id order by s.ordinal), '{}'::uuid[]) into v_expected
    from public.composer_batch_slots s
    join public.posts p on p.id = s.post_id
   where s.collection_id = p_group_id
     and s.generation_status = 'ready'
     and p.author_id = p_user_id and p.workspace_id = p_workspace_id and p.project_id = p_project_id
     and p.status = 'draft';

  select coalesce(array_agg((t.value->>'slotId')::uuid order by t.ordinality), '{}'::uuid[])
    into v_payload_slots
    from jsonb_array_elements(p_proposals) with ordinality as t(value, ordinality);

  for v_index in 1..greatest(coalesce(cardinality(v_expected), 0), coalesce(cardinality(v_payload_slots), 0)) loop
    if v_payload_slots[v_index] is distinct from v_expected[v_index] then
      v_mismatch := coalesce(v_payload_slots[v_index], v_expected[v_index]);
      exit;
    end if;
  end loop;
  if v_mismatch is not null then perform private.batch_schedule_reject('conflict', v_mismatch, null); end if;

  for v_index in 2..coalesce(cardinality(v_payload_slots), 0) loop
    if (p_proposals->(v_index - 1)->>'proposedAtUtc')::timestamptz
      <= (p_proposals->(v_index - 2)->>'proposedAtUtc')::timestamptz
    then perform private.batch_schedule_reject('conflict', v_payload_slots[v_index], null); end if;
  end loop;

  for v_proposal in select value from jsonb_array_elements(p_proposals) loop
    v_slot_id := (v_proposal->>'slotId')::uuid;
    v_post_id := (v_proposal->>'postId')::uuid;
    v_instant := (v_proposal->>'proposedAtUtc')::timestamptz;
    v_time_zone := v_proposal->>'timeZone';

    select * into v_slot from public.composer_batch_slots
     where id = v_slot_id and collection_id = p_group_id and user_id = p_user_id
       and workspace_id = p_workspace_id and project_id = p_project_id
     for update;
    if not found then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

    if v_slot.generation_status <> 'ready' then
      perform private.batch_schedule_reject('not_eligible', v_slot_id, jsonb_build_object(
        'reason', case v_slot.generation_status
          when 'failed' then 'generation_failed'
          when 'skipped' then 'slot_skipped'
          else 'generation_pending' end));
    end if;
    if v_slot.post_id is distinct from v_post_id then
      perform private.batch_schedule_reject('conflict', v_slot_id, null);
    end if;

    select * into v_post from public.posts where id = v_post_id for update;
    if not found then
      perform private.batch_schedule_reject('not_eligible', v_slot_id,
        jsonb_build_object('reason', 'post_unavailable'));
    end if;
    if v_post.author_id <> p_user_id or v_post.workspace_id <> p_workspace_id
      or v_post.project_id <> p_project_id
    then perform private.batch_schedule_reject('foreign_owner', null, null); end if;

    if private.batch_composite_revision(v_post) is distinct from (v_proposal->>'compositeRevision') then
      perform private.batch_schedule_reject('stale_revision', v_slot_id, jsonb_build_object(
        'current', private.batch_composite_revision(v_post)));
    end if;

    if v_post.status <> 'draft' then
      perform private.batch_schedule_reject('not_eligible', v_slot_id, jsonb_build_object(
        'reason', case when v_post.status in ('scheduled', 'publishing', 'done')
          then 'already_settled' else 'post_not_draft' end));
    end if;

    begin
      perform private.assert_post_schedule_mutable(v_post);
    exception when sqlstate 'P0001' then
      perform private.batch_schedule_reject('conflict', v_slot_id, null);
    end;

    select * into v_plan from public.post_schedule_plans where post_id = v_post_id for update;
    if found and v_plan.lifecycle <> 'canceled' then
      perform private.batch_schedule_reject('conflict', v_slot_id, null);
    end if;

    if v_instant <= p_now then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;

    if v_time_zone is null
      or not private.is_time_zone(v_time_zone)
    then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;

    if btrim(coalesce(v_post.source_text, '')) = '' then
      raise exception 'schedule_asset_not_ready';
    end if;

    perform private.post_schedule_assets(v_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision);

    v_post_ids := v_post_ids || v_post_id;
  end loop;

  for v_proposal in select value from jsonb_array_elements(p_proposals) loop
    v_slot_id := (v_proposal->>'slotId')::uuid;
    v_instant := (v_proposal->>'proposedAtUtc')::timestamptz;

    for v_other in select value from jsonb_array_elements(p_proposals) loop
      if (v_other->>'slotId')::uuid <> v_slot_id
        and abs(extract(epoch from (v_instant - (v_other->>'proposedAtUtc')::timestamptz))) < v_gap
      then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;
    end loop;

    if exists (
      select 1 from public.post_schedule_plans pl
       where pl.account_id = v_account.id
         and pl.lifecycle <> 'canceled'
         and not (pl.post_id = any (v_post_ids))
         and abs(extract(epoch from (pl.instant_utc - v_instant))) < v_gap
    ) then perform private.batch_schedule_reject('conflict', v_slot_id, null); end if;
  end loop;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id;

  for v_proposal in select value from jsonb_array_elements(p_proposals) loop
    v_slot_id := (v_proposal->>'slotId')::uuid;
    v_post_id := (v_proposal->>'postId')::uuid;
    v_instant := (v_proposal->>'proposedAtUtc')::timestamptz;
    v_time_zone := v_proposal->>'timeZone';

    select * into v_post from public.posts where id = v_post_id;
    v_content := coalesce(v_post.source_text, '');

    if v_post.product_link_included then
      if v_project_url is null then raise exception 'schedule_link_unavailable'; end if;
      v_link := jsonb_build_object('kind', 'reply', 'url', v_project_url);
    else
      v_link := jsonb_build_object('kind', 'none');
    end if;
    v_intent := coalesce(v_post.publication_intent, jsonb_build_object('kind', 'standalone'));

    v_assets := private.post_schedule_assets(v_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision);
    v_public_assets := private.post_schedule_public_assets(v_assets);
    v_payload := private.post_schedule_payload(v_post_id, p_user_id, p_workspace_id, p_project_id,
      v_post.media_revision, v_content, v_account.language, v_link, v_intent, v_assets);

    insert into public.post_schedule_plans(
      post_id, user_id, workspace_id, project_id, account_id, approved_revision,
      approved_media_revision, approved_link_revision, instant_utc, display_timezone,
      input_local, auto_constraints, content, ordered_assets, publication_intent, link_choice,
      payload, preview_digest
    ) values (
      v_post_id, p_user_id, p_workspace_id, p_project_id, v_account.id,
      coalesce(v_post.draft_revision, 0), v_post.media_revision, v_post.product_link_revision,
      v_instant, v_time_zone,
      null, null,
      v_content, v_public_assets, v_intent, v_link, v_payload,
      private.post_schedule_digest('batch', v_post_id, coalesce(v_post.draft_revision, 0),
        v_post.media_revision, v_post.product_link_revision, null, v_account.id, v_content,
        v_public_assets, v_intent, v_link, v_instant, v_time_zone, null, null)
    ) returning id into v_plan_id;

    update public.posts set status = 'scheduled', scheduled_at = v_instant, claimed_at = null
     where id = v_post_id;
    perform private.materialize_post_schedule_target(v_post_id, v_account.id, v_payload,
      p_user_id, p_workspace_id, p_project_id);

    v_scheduled := v_scheduled || jsonb_build_array(jsonb_build_object(
      'slotId', v_slot_id, 'postId', v_post_id,
      'scheduledAtUtc', to_char(v_instant at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ));
  end loop;

  v_result := jsonb_build_object('ok', true, 'actionId', p_action_id, 'scheduled', v_scheduled);
  update public.composer_batch_collections
     set confirmed_at = coalesce(confirmed_at, p_now), confirmed_action_id = coalesce(confirmed_action_id, p_action_id)
   where id = p_group_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'batchConfirm', v_request_digest, v_result);
  return v_result;
end;
$$;
