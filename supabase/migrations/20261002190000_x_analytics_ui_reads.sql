
create function public.x_analytics_activity_state(p_workspace uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce((select jsonb_build_object(
    'state', case when a.last_active_at < now() - interval '7 days' then 'paused' else a.state end,
    'pendingReturnRefresh', a.pending_return_refresh)
    from public.x_workspace_activity a where a.workspace_id = p_workspace),
    '{"state":"active","pendingReturnRefresh":false}'::jsonb);
$$;

create function public.x_analytics_pin_stamp(p_workspace uuid, p_x text, p_cutoff timestamptz)
returns text language sql stable security definer set search_path = '' as $$
  with candidates as materialized (
    select p.post_id, p.kind, p.created_at, p.text from public.x_own_posts p
    where p.workspace_id = p_workspace and p.x_user_id = p_x and p.first_seen_at <= p_cutoff
  )
  select concat_ws(':', (select count(*) from candidates),
    (select count(*) from public.x_post_metric_snapshots s join candidates p using (post_id)
      where s.workspace_id = p_workspace and s.x_user_id = p_x and s.observed_at <= p_cutoff),
    coalesce((select md5(string_agg(md5(jsonb_build_array(post_id,kind,created_at,text)::text), '' order by post_id collate "C")) from candidates), '-'));
$$;

create function public.x_analytics_view_context(p_workspace uuid, p_x text, p_as_of timestamptz default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_tz text := 'UTC'; v_raw text; v_now timestamptz := coalesce(p_as_of, now()); v_coverage jsonb;
begin
  select timezone into v_raw from public.workspaces where id = p_workspace;
  if exists (select 1 from pg_catalog.pg_timezone_names where name = v_raw) then v_tz := v_raw; end if;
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

drop function public.x_analytics_period_posts(uuid,text,integer,date,date,text[],text,integer,boolean,bigint,timestamptz,text,timestamptz,timestamptz,timestamptz);
create function public.x_analytics_period_posts(
  p_workspace uuid, p_x text, p_days integer, p_from date, p_to date, p_kinds text[], p_sort text, p_limit integer,
  p_after_null boolean, p_after_value bigint, p_after_created timestamptz, p_after_post text,
  p_as_of timestamptz, p_since timestamptz, p_until timestamptz,
  p_q text default null, p_pin boolean default false, p_cutoff timestamptz default null
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_read jsonb; v_since timestamptz; v_until timestamptz; v_cutoff timestamptz;
begin
  if p_sort is null or p_sort not in ('recent','views','likes','reposts','replies','bookmarks','interactions') then raise exception 'x_analytics_invalid_sort'; end if;
  if (p_since is null) <> (p_until is null) then raise exception 'x_analytics_invalid_period'; end if;
  if p_q is not null and (length(btrim(p_q)) < 1 or length(btrim(p_q)) > 100) then raise exception 'x_analytics_invalid_query'; end if;
  v_read := public.x_analytics_period_read(p_workspace,p_x,p_days,p_from,p_to,'{}'::text[],p_as_of);
  v_since := coalesce(p_since,(v_read->>'start')::timestamptz);
  v_until := coalesce(p_until,(v_read->>'end')::timestamptz);
  v_cutoff := case when p_pin then coalesce(p_cutoff,now()) end;
  return jsonb_build_object('read',v_read,'since',v_since,'until',v_until,'cutoff',v_cutoff,
    'dataStamp', (select concat_ws(':',v_read->>'corpusVersion',count(*)::text,
      coalesce(floor(extract(epoch from max(m.observed_at))*1000000)::bigint::text,'-'))
      from public.x_post_metric_snapshots m where m.workspace_id=p_workspace and m.x_user_id=p_x),
    'stamp', case when p_pin then public.x_analytics_pin_stamp(p_workspace,p_x,v_cutoff) else
      (select concat_ws(':',v_read->>'corpusVersion',count(*)::text,
        coalesce(floor(extract(epoch from max(m.observed_at))*1000000)::bigint::text,'-'))
       from public.x_post_metric_snapshots m where m.workspace_id=p_workspace and m.x_user_id=p_x) end,
    'posts',coalesce((select jsonb_agg(q.post order by (q.metric is null),q.metric desc,q.created_at desc,q.post_id collate "C" desc) from (
      select * from (
        select p.created_at,p.post_id,
          case p_sort when 'views' then s.views when 'likes' then s.likes when 'reposts' then s.reposts
            when 'replies' then s.replies when 'bookmarks' then s.bookmarks
            when 'interactions' then s.likes+s.replies+s.reposts+s.quotes+s.bookmarks end as metric,
          jsonb_build_object('postId',p.post_id,'kind',p.kind,'createdAt',p.created_at,'text',p.text,'textComplete',p.text_complete,
            'quotedPostId',p.quoted_post_id,'quotedAuthorId',p.quoted_author_id,'inReplyToId',p.in_reply_to_id,
            'inReplyToUserId',p.in_reply_to_user_id,'conversationId',p.conversation_id,'mediaCount',p.media_count,
            'urlEntityCount',p.url_entity_count,'source',p.source,'firstSeenAt',p.first_seen_at,
            'fetchedAt',p.fetched_at,'collectorVersion',p.collector_version,
            'latest',case when s.post_id is null then null else jsonb_build_object('views',s.views,'likes',s.likes,
              'replies',s.replies,'reposts',s.reposts,'quotes',s.quotes,'bookmarks',s.bookmarks,'observedAt',s.observed_at) end) as post
        from public.x_own_posts p left join lateral (
          select * from public.x_post_metric_snapshots m where m.workspace_id=p.workspace_id and m.x_user_id=p.x_user_id
            and m.post_id=p.post_id and (not p_pin or m.observed_at <= v_cutoff)
          order by m.observed_at desc,m.run_id limit 1
        ) s on true
        where p.workspace_id=p_workspace and p.x_user_id=p_x and (not p_pin or p.first_seen_at <= v_cutoff)
          and (p_kinds is null or p.kind=any(p_kinds)) and p.created_at >= v_since and p.created_at < v_until
          and (p_q is null or p.text ilike '%' || replace(replace(replace(btrim(p_q), E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%' escape E'\\')
      ) r where p_after_created is null
        or (not p_after_null and (r.metric is null or r.metric < p_after_value or (r.metric=p_after_value
          and (r.created_at < p_after_created or (r.created_at=p_after_created and r.post_id collate "C" < p_after_post collate "C")))))
        or (p_after_null and r.metric is null and (r.created_at < p_after_created
          or (r.created_at=p_after_created and r.post_id collate "C" < p_after_post collate "C")))
      order by (r.metric is null),r.metric desc,r.created_at desc,r.post_id collate "C" desc
      limit greatest(1,least(coalesce(p_limit,100),101))
    ) q),'[]'::jsonb));
end $$;

revoke all on function public.x_analytics_activity_state(uuid) from public,anon,authenticated;
grant execute on function public.x_analytics_activity_state(uuid) to service_role;
revoke all on function public.x_analytics_pin_stamp(uuid,text,timestamptz) from public,anon,authenticated;
grant execute on function public.x_analytics_pin_stamp(uuid,text,timestamptz) to service_role;
revoke all on function public.x_analytics_view_context(uuid,text,timestamptz) from public,anon,authenticated;
grant execute on function public.x_analytics_view_context(uuid,text,timestamptz) to service_role;
revoke all on function public.x_analytics_period_posts(uuid,text,integer,date,date,text[],text,integer,boolean,bigint,timestamptz,text,timestamptz,timestamptz,timestamptz,text,boolean,timestamptz) from public,anon,authenticated;
grant execute on function public.x_analytics_period_posts(uuid,text,integer,date,date,text[],text,integer,boolean,bigint,timestamptz,text,timestamptz,timestamptz,timestamptz,text,boolean,timestamptz) to service_role;

create function public.x_analytics_export_daily(
  p_workspace uuid, p_x text, p_days integer, p_from date, p_to date, p_as_of timestamptz
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_read jsonb; v_cutoff timestamptz := now(); v_until timestamptz;
begin
  v_read := public.x_analytics_period_read(p_workspace,p_x,p_days,p_from,p_to,'{}'::text[],p_as_of);
  v_until := least((v_read->>'end')::timestamptz,v_cutoff);
  return v_read || jsonb_build_object(
    'profiles', coalesce((select jsonb_agg(jsonb_build_object('observedAt',s.observed_at,'followers',s.followers)
      order by s.observed_at,s.run_id) from public.x_profile_snapshots s
      where s.workspace_id=p_workspace and s.x_user_id=p_x and s.observed_at <= v_until),'[]'::jsonb),
    'deltas', coalesce((select jsonb_agg(jsonb_build_object('postId',x.post_id,'runId',x.run_id,'observedAt',x.observed_at,
      'counters',x.counters,'prevRunId',x.prev_run_id,'prevObservedAt',x.prev_observed_at,'prevCounters',x.prev_counters)
      order by x.observed_at,x.post_id) from (
        select s.post_id,s.run_id,s.observed_at,
          jsonb_build_object('views',s.views,'likes',s.likes,'replies',s.replies,'reposts',s.reposts,'quotes',s.quotes,'bookmarks',s.bookmarks) as counters,
          lag(s.run_id) over w as prev_run_id,lag(s.observed_at) over w as prev_observed_at,
          lag(jsonb_build_object('views',s.views,'likes',s.likes,'replies',s.replies,'reposts',s.reposts,'quotes',s.quotes,'bookmarks',s.bookmarks)) over w as prev_counters
        from public.x_post_metric_snapshots s join public.x_own_posts p
          on p.workspace_id=s.workspace_id and p.x_user_id=s.x_user_id and p.post_id=s.post_id
        where s.workspace_id=p_workspace and s.x_user_id=p_x and p.first_seen_at <= v_cutoff and s.observed_at <= v_until
        window w as (partition by s.post_id order by s.observed_at,s.run_id)
      ) x where x.prev_observed_at is not null and x.observed_at >= (v_read->>'start')::timestamptz),'[]'::jsonb),
    'csv', coalesce((select jsonb_agg(jsonb_build_object('date',d.file_date,'field',d.field,'value',d.value,'partial',d.partial)
      order by d.file_date,d.field) from public.x_account_daily_csv d
      where d.workspace_id=p_workspace and d.x_user_id=p_x and d.updated_at <= v_cutoff
        and d.file_date between (v_read->>'from')::date and (v_read->>'to')::date),'[]'::jsonb),
    'cutoff',v_cutoff,'pinStamp',public.x_analytics_pin_stamp(p_workspace,p_x,v_cutoff));
end $$;
revoke all on function public.x_analytics_export_daily(uuid,text,integer,date,date,timestamptz) from public,anon,authenticated;
grant execute on function public.x_analytics_export_daily(uuid,text,integer,date,date,timestamptz) to service_role;
