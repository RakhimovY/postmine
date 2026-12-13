

drop function public.x_analytics_period_read(uuid,text,integer,date,date,text[],timestamptz,text);
create or replace function public.x_analytics_period_read(
  p_workspace uuid, p_x text, p_days integer, p_from date, p_to date, p_parts text[], p_as_of timestamptz,
  p_time_zone text default null, p_until timestamptz default null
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
  v_tracked jsonb;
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
  v_today := (coalesce(p_as_of, now()) at time zone v_tz)::date;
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

  if 'tracked' = any (p_parts) then
    v_tracked := (
      with ord as (
        select (row_number() over (order by g.d) - 1)::int as idx, g.d::date as day, g.d at time zone v_tz as start
        from generate_series(v_prev_from::timestamp, (v_to + 1)::timestamp, interval '1 day') g(d)
      ),
      bounds as (
        select array_agg(o.start order by o.idx) as starts
        from ord o where o.idx < (select count(*) - 1 from ord)
      ),
      cand as (
        select m.post_id, m.observed_at, m.run_id, m.views, m.likes, m.replies, m.reposts, m.quotes, m.bookmarks
        from public.x_post_metric_snapshots m
        where m.workspace_id = p_workspace and m.x_user_id = p_x
          and m.observed_at >= v_day_start and m.observed_at <= v_day_end
          and (p_until is null or m.observed_at <= p_until)
        union all
        select prev.post_id, prev.observed_at, prev.run_id, prev.views, prev.likes, prev.replies, prev.reposts, prev.quotes, prev.bookmarks
        from public.x_own_posts po
        cross join lateral (
          select m.post_id, m.observed_at, m.run_id, m.views, m.likes, m.replies, m.reposts, m.quotes, m.bookmarks
          from public.x_post_metric_snapshots m
          where m.workspace_id = po.workspace_id and m.x_user_id = po.x_user_id and m.post_id = po.post_id
            and m.observed_at < v_day_start and (p_until is null or m.observed_at <= p_until)
          order by m.observed_at desc, m.run_id desc
          limit 1) prev
        where po.workspace_id = p_workspace and po.x_user_id = p_x
      ),
      counted as (
        select c.post_id, c.observed_at, c.run_id, c.views, c.likes, c.replies, c.reposts, c.quotes, c.bookmarks,
          case when c.likes is not null and c.replies is not null and c.reposts is not null
            and c.quotes is not null and c.bookmarks is not null
            then c.likes + c.replies + c.reposts + c.quotes + c.bookmarks end as interactions
        from cand c
      ),
      pairs as (
        select k.observed_at,
          lag(k.observed_at) over w as prev_at,
          k.views - lag(k.views) over w as d_views,
          k.likes - lag(k.likes) over w as d_likes,
          k.replies - lag(k.replies) over w as d_replies,
          k.reposts - lag(k.reposts) over w as d_reposts,
          k.quotes - lag(k.quotes) over w as d_quotes,
          k.bookmarks - lag(k.bookmarks) over w as d_bookmarks,
          k.interactions - lag(k.interactions) over w as d_publicInteractions
        from counted k
        window w as (partition by k.post_id order by k.observed_at, k.run_id)
      ),
      attributed as (
        select pr.*, width_bucket(pr.observed_at, b.starts) - 1 as i0, b.starts
        from pairs pr cross join bounds b
        where pr.prev_at is not null and pr.observed_at >= v_day_start
          and (p_days is null or (pr.observed_at >= v_start and pr.observed_at < v_end))
      ),
      placed as (
        select a.*, case when a.i0 >= 1 and a.starts[a.i0 + 1] = a.observed_at then a.i0 - 1 else a.i0 end as idx
        from attributed a
      ),
      agg as (
        select o.day, min(p.prev_at) as since,
          sum(p.d_views) as s_views, bool_or(p.d_views is null) as u_views,
          sum(p.d_likes) as s_likes, bool_or(p.d_likes is null) as u_likes,
          sum(p.d_replies) as s_replies, bool_or(p.d_replies is null) as u_replies,
          sum(p.d_reposts) as s_reposts, bool_or(p.d_reposts is null) as u_reposts,
          sum(p.d_quotes) as s_quotes, bool_or(p.d_quotes is null) as u_quotes,
          sum(p.d_bookmarks) as s_bookmarks, bool_or(p.d_bookmarks is null) as u_bookmarks,
          sum(p.d_publicInteractions) as s_publicInteractions, bool_or(p.d_publicInteractions is null) as u_publicInteractions
        from placed p join ord o on o.idx = p.idx
        where o.day between v_from and v_to
        group by o.day
      )
      select jsonb_build_object(
        'pairs', (select count(*) from pairs pr where pr.prev_at is not null and pr.observed_at >= v_day_start),
        'days', coalesce((select jsonb_agg(jsonb_build_object('day', a.day, 'since', a.since, 'values', jsonb_build_object(
          'views', case when a.u_views then null else a.s_views end,
          'likes', case when a.u_likes then null else a.s_likes end,
          'replies', case when a.u_replies then null else a.s_replies end,
          'reposts', case when a.u_reposts then null else a.s_reposts end,
          'quotes', case when a.u_quotes then null else a.s_quotes end,
          'bookmarks', case when a.u_bookmarks then null else a.s_bookmarks end,
          'publicInteractions', case when a.u_publicInteractions then null else a.s_publicInteractions end)) order by a.day)
          from agg a), '[]'::jsonb))
    );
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
      jsonb_build_object('days', v_streak, 'endsOn', v_streak_end, 'atLeast', v_at_least) end,
    'tracked', v_tracked
  );
end $$;
revoke all on function public.x_analytics_period_read(uuid,text,integer,date,date,text[],timestamptz,text,timestamptz) from public, anon, authenticated;
grant execute on function public.x_analytics_period_read(uuid,text,integer,date,date,text[],timestamptz,text,timestamptz) to service_role;

create or replace function public.x_analytics_export_daily(
  p_workspace uuid, p_x text, p_days integer, p_from date, p_to date, p_as_of timestamptz
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_read jsonb; v_cutoff timestamptz := now(); v_until timestamptz;
begin
  v_read := public.x_analytics_period_read(p_workspace,p_x,p_days,p_from,p_to,'{tracked}'::text[],p_as_of,null,v_cutoff);
  v_until := least((v_read->>'end')::timestamptz,v_cutoff);
  return v_read || jsonb_build_object(
    'profiles', coalesce((select jsonb_agg(jsonb_build_object('observedAt',s.observed_at,'followers',s.followers)
      order by s.observed_at,s.run_id) from public.x_profile_snapshots s
      where s.workspace_id=p_workspace and s.x_user_id=p_x and s.observed_at <= v_until),'[]'::jsonb),
    'csv', coalesce((select jsonb_agg(jsonb_build_object('date',d.file_date,'field',d.field,'value',d.value,'partial',d.partial)
      order by d.file_date,d.field) from public.x_account_daily_csv d
      where d.workspace_id=p_workspace and d.x_user_id=p_x and d.updated_at <= v_cutoff
        and d.file_date between (v_read->>'from')::date and (v_read->>'to')::date),'[]'::jsonb),
    'cutoff',v_cutoff,'pinStamp',public.x_analytics_pin_stamp(p_workspace,p_x,v_cutoff));
end $$;

