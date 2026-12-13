create table public.x_api_usage (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('twitterapi','official')),
  op text not null,
  feature text not null check (btrim(feature) <> ''),
  workspace_id uuid references public.workspaces(id) on delete cascade,
  user_id uuid references auth.users(id) on delete cascade,
  x_account_id text,
  scope_id text not null check (btrim(scope_id) <> ''),
  attempt integer not null check (attempt > 0),
  outcome text not null default 'reserved' check (outcome in ('reserved','ok','failed')),
  http_status integer,
  rows_returned integer not null default 0 check (rows_returned >= 0),
  estimated_credits numeric not null check (estimated_credits >= 0),
  estimate_basis text not null check (estimate_basis in ('documented','pilot_observed','unknown')),
  basis_ref text not null,
  day text not null,
  created_at timestamptz not null default clock_timestamp(),
  check ((provider='official' and estimated_credits=0 and op in
    ('oauth_token','oauth_revoke','users_me','tweet_create','media_upload','media_metadata','tweet_delete','bookmarks'))
    or (provider='twitterapi' and op in
    ('advanced_search','tweet_replies','tweets_by_ids','users_by_ids','user_info','user_search','user_tweet_timeline','user_followers','user_followings','list_members')))
);
create index x_api_usage_day on public.x_api_usage(day) where provider='twitterapi';
create index x_api_usage_scope on public.x_api_usage(scope_id);
create index x_api_usage_account_day on public.x_api_usage(workspace_id,user_id,x_account_id,day);
alter table public.x_api_usage enable row level security;
revoke all on public.x_api_usage from public,anon,authenticated;
grant select on public.x_api_usage to authenticated;
grant all on public.x_api_usage to service_role;
create policy x_api_usage_owner_select on public.x_api_usage for select to authenticated
  using (user_id=(select auth.uid()));
create policy x_api_usage_permanent_select on public.x_api_usage as restrictive for select to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create function private.x_api_usage_day() returns text language sql stable set search_path='' as $$
  select to_char(statement_timestamp() at time zone 'UTC','YYYY-MM-DD');
$$;
revoke all on function private.x_api_usage_day() from public,anon,authenticated;
grant execute on function private.x_api_usage_day() to service_role;

create function public.x_api_reserve_usage(
  p_provider text,p_op text,p_feature text,p_workspace_id uuid,p_user_id uuid,p_x_account_id text,
  p_scope_id text,p_attempt integer,p_estimated_credits numeric,p_estimate_basis text,p_basis_ref text,
  p_daily_cap numeric default null,p_account_cap numeric default null,p_run_cap numeric default null,
  p_check_only boolean default false
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare v_day text:=private.x_api_usage_day(); v_sum numeric; v_id uuid;
  v_replies boolean:=p_feature in ('replies_sync','replies_context','replies_identity','my_replies','own_parents','home_mentions_prewarm');
begin
  if p_estimated_credits<0 or p_estimated_credits is null or p_estimated_credits in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)
    or (p_provider='official' and p_estimated_credits<>0)
    or p_attempt is null or p_attempt<1 or p_scope_id is null or btrim(p_scope_id)=''
    then raise exception 'x_api_invalid_reservation'; end if;
  if exists(select 1 from unnest(array[p_daily_cap,p_account_cap,p_run_cap]) c where c is not null
    and (c<=0 or c<>trunc(c) or c in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)))
    then raise exception 'x_api_invalid_cap'; end if;
  if p_provider='twitterapi' and p_estimated_credits>0 then
    if p_run_cap is not null or (v_replies and p_account_cap is not null) then
      perform pg_advisory_xact_lock(hashtextextended('x_api_usage:scope:'||p_scope_id,0));
    end if;
    if v_replies and p_account_cap is not null then
      if p_workspace_id is null or p_user_id is null or p_x_account_id is null then raise exception 'x_api_missing_account'; end if;
      perform pg_advisory_xact_lock(hashtextextended('x_api_usage:account:'||p_workspace_id||':'||p_user_id||':'||p_x_account_id||':'||v_day,0));
    end if;
    perform pg_advisory_xact_lock(hashtextextended('x_api_usage:day:'||v_day,0));
    if p_run_cap is not null then
      select coalesce(sum(estimated_credits),0) into v_sum from public.x_api_usage
        where provider='twitterapi' and scope_id=p_scope_id;
      if v_sum>=p_run_cap then return jsonb_build_object('kind','pause','reason','run_credit_cap'); end if;
    end if;
    if v_replies and p_account_cap is not null then
      select coalesce(sum(estimated_credits),0) into v_sum from public.x_api_usage
        where provider='twitterapi' and workspace_id=p_workspace_id and user_id=p_user_id and x_account_id=p_x_account_id and day=v_day
        and feature in ('replies_sync','replies_context','replies_identity','my_replies','own_parents','home_mentions_prewarm');
      if v_sum>=p_account_cap then return jsonb_build_object('kind','pause','reason','daily_credit_cap'); end if;
    end if;
    if p_daily_cap is not null then
      select coalesce(sum(estimated_credits),0) into v_sum from public.x_api_usage where provider='twitterapi' and day=v_day;
      if v_sum+p_estimated_credits>p_daily_cap then return jsonb_build_object('kind','pause','reason','daily_credit_cap'); end if;
    end if;
  end if;
  if p_check_only then return jsonb_build_object('kind','allow'); end if;
  insert into public.x_api_usage(provider,op,feature,workspace_id,user_id,x_account_id,scope_id,attempt,estimated_credits,estimate_basis,basis_ref,day)
    values(p_provider,p_op,p_feature,p_workspace_id,p_user_id,p_x_account_id,p_scope_id,p_attempt,p_estimated_credits,p_estimate_basis,p_basis_ref,v_day)
    returning id into v_id;
  return jsonb_build_object('kind','reserved','id',v_id);
end $$;

create function public.x_api_finalize_usage(p_id uuid,p_outcome text,p_http_status integer,p_rows_returned integer,
  p_estimated_credits numeric,p_estimate_basis text,p_basis_ref text)
returns boolean language plpgsql security invoker set search_path='' as $$
begin
  if p_outcome not in ('ok','failed') or p_rows_returned<0 or p_estimated_credits<0
    or p_estimated_credits in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric) then raise exception 'x_api_invalid_finalize'; end if;
  update public.x_api_usage set outcome=p_outcome,http_status=p_http_status,rows_returned=p_rows_returned,
    estimated_credits=least(estimated_credits,p_estimated_credits),estimate_basis=p_estimate_basis,basis_ref=p_basis_ref
    where id=p_id and outcome='reserved';
  return found;
end $$;
revoke all on function public.x_api_reserve_usage(text,text,text,uuid,uuid,text,text,integer,numeric,text,text,numeric,numeric,numeric,boolean) from public,anon,authenticated;
grant execute on function public.x_api_reserve_usage(text,text,text,uuid,uuid,text,text,integer,numeric,text,text,numeric,numeric,numeric,boolean) to service_role;
revoke all on function public.x_api_finalize_usage(uuid,text,integer,integer,numeric,text,text) from public,anon,authenticated;
grant execute on function public.x_api_finalize_usage(uuid,text,integer,integer,numeric,text,text) to service_role;

create or replace function public.home_claim_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_source text,p_discovery jsonb,p_retry boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; op uuid:=gen_random_uuid(); req uuid:=gen_random_uuid(); receipt uuid;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  if p_source not in ('own','mentions','niche') or (p_source='niche' and (p_discovery->>'purpose' is distinct from 'home')) then raise exception 'home_invalid_source'; end if;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source for update;
  if found then
    if p_retry and r.generation<>a.generation and exists(select 1 from jsonb_array_elements(a.admitted_work) w
      where w->>'stepId'=r.id::text and w->>'operationId'=r.operation_id::text and (w->>'revision')::integer=r.revision)
      and r.step->'dispatch'->>'state'='not_dispatched'
      and not exists(select 1 from public.x_api_usage u where u.scope_id=r.operation_id::text)
    then
      update public.home_source_steps set generation=a.generation,lease_token=gen_random_uuid(),
        step=step||jsonb_build_object('leaseExpiresAt',a.expires_at,'status','pending','retryable',false,'pauseReason',null)
        where id=r.id returning * into r;
      return private.home_source_lease(s,a,r,true);
    end if;
    return private.home_source_lease(s,a,r);
  end if;
  if p_retry or a.generation<>0 then raise exception 'home_retry_work_only'; end if;
  insert into public.home_source_steps(id,scope_id,attempt_id,source,operation_id,generation,discovery,step)
  values(p_step,s.id,a.id,p_source,op,a.generation,p_discovery,jsonb_build_object(
    'source',p_source,'stepId',p_step,'operationId',op,'leaseExpiresAt',a.expires_at,'dispatch',jsonb_build_object('state','not_dispatched'),
    'status','pending','retryable',false,'pauseReason',null,'cursor',null,'hasMore',false,'invocationSettled',false,
    'providerEnd',false,'contentRevision',null,'dataRevision',null)) returning * into r;
  if p_source in ('own','mentions') then
    insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,source_step_id)
      values(s.id,op,req,'source_read',r.id) returning id into receipt;
    update public.home_source_steps set step=step||jsonb_build_object('dispatch',jsonb_build_object(
      'state','unknown','outcome','running','requestId',req,'admissionReceiptId',receipt::text)) where id=r.id returning * into r;
  end if;
  return private.home_source_lease(s,a,r,true);
end $$;

create or replace function public.home_checkpoint_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_source text,p_revision integer,p_lease uuid,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; d jsonb:=p_page->'step'->'dispatch'; receipt public.home_local_receipts;
  reservation public.home_source_reservations; usage public.x_api_usage; previous_index integer;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.revision is distinct from p_revision or r.lease_token is distinct from p_lease or r.generation<>a.generation then raise exception 'home_stale_revision'; end if;
  if p_page->>'source' is distinct from r.source or p_page->'step'->>'operationId' is distinct from r.operation_id::text
    or p_page->'step'->>'stepId' is distinct from r.id::text then raise exception 'home_invalid_checkpoint'; end if;
  if d->>'state' is null or d->>'state' not in ('not_dispatched','unknown','succeeded','dispatched_failed')
    then raise exception 'home_invalid_checkpoint'; end if;
  if (p_page->'step'->>'leaseExpiresAt')::timestamptz is distinct from date_trunc('milliseconds',(r.step->>'leaseExpiresAt')::timestamptz)
    and not (p_page->'step'->>'leaseExpiresAt' is null and not (d->>'state'='unknown' and d->>'outcome'='running'))
    then raise exception 'home_invalid_checkpoint'; end if;
  if d->>'state'<>'not_dispatched' then
    if r.source in ('own','mentions') then
      select * into receipt from public.home_local_receipts where id::text=d->>'admissionReceiptId' and scope_id=s.id
        and operation_id=r.operation_id and request_id::text=d->>'requestId' and domain='source_read';
      if not found then raise exception 'home_invalid_receipt'; end if;
      if d->>'state'='succeeded' then
        update public.home_local_receipts set completed_at=clock_timestamp(),result=p_page where id=receipt.id;
      end if;
    else
      select * into reservation from public.home_source_reservations where operation_id=r.operation_id and scope_id=s.id
        and usage_id::text=d->>'admissionReceiptId';
      if not found then raise exception 'home_invalid_receipt'; end if;
      select * into usage from public.x_api_usage where id=reservation.usage_id and scope_id=r.operation_id::text
        and scope_id=d->>'requestId' and workspace_id=s.workspace_id and user_id=s.user_id and x_account_id=s.x_account_id;
      if not found or (d->>'state'='succeeded' and usage.outcome<>'ok')
        or (d->>'state'='dispatched_failed' and (usage.outcome<>'failed' or d->>'failureRetryEvidenceId' is not null))
        then raise exception 'home_invalid_receipt'; end if;
      if d->>'state'='unknown' and d->>'outcome'='running' then
        if usage.outcome<>'reserved' or reservation.acknowledged_revision<>r.revision
          or r.step->'dispatch'->>'state' not in ('not_dispatched','succeeded')
          or (r.step->>'invocationSettled')::boolean then raise exception 'home_invalid_wire_transition'; end if;
        if p_page->'candidates' is distinct from r.checkpoint->'candidates' then raise exception 'home_invalid_wire_transition'; end if;
        if r.step->'dispatch'->>'state'='not_dispatched' then
          if reservation.page_index<>0 then raise exception 'home_invalid_wire_transition'; end if;
        else
          select page_index into previous_index from public.home_source_reservations where operation_id=r.operation_id
            and usage_id::text=r.step->'dispatch'->>'admissionReceiptId';
          if previous_index is null or reservation.page_index<>previous_index+1 then raise exception 'home_invalid_wire_transition'; end if;
        end if;
      elsif r.step->'dispatch'->>'state'='unknown' and d->>'admissionReceiptId' is distinct from r.step->'dispatch'->>'admissionReceiptId'
        then raise exception 'home_invalid_receipt'; end if;
    end if;
  elsif exists(select 1 from public.x_api_usage u where u.scope_id=r.operation_id::text)
    or r.step->'dispatch'->>'state'<>'not_dispatched' then raise exception 'home_paid_fenced'; end if;
  update public.home_source_steps set checkpoint=p_page,step=p_page->'step',revision=revision+1 where id=r.id returning * into r;
  return private.home_source_lease(s,a,r,true);
end $$;

create or replace function public.home_reserve_feeds_search(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_operation uuid,p_revision integer,p_lease uuid,p_page_index integer,p_op text,p_day text,
  p_estimated_credits integer,p_estimate_basis text,p_basis_ref text,p_cap numeric)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; usage uuid; previous public.home_source_reservations; v_day text:=private.x_api_usage_day(); admission jsonb;
begin
  if p_op is distinct from 'advanced_search' or p_page_index is null or p_page_index not between 0 and 2
    or p_estimated_credits is distinct from 300 or p_estimate_basis is distinct from 'pilot_observed'
    or p_basis_ref is null or btrim(p_basis_ref)='' or (p_cap is not null and (p_cap<=0 or p_cap<>trunc(p_cap) or p_cap in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)))
    or p_basis_ref is distinct from 'feeds full-page reservation: 15 credits/row x 20 rows (INTEGRATION.md:7)'
  then raise exception 'home_invalid_reservation'; end if;
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='niche' for update;
  if not found or s.current_attempt_id is distinct from a.id or r.operation_id is distinct from p_operation then return jsonb_build_object('kind','stale'); end if;
  if not pg_try_advisory_xact_lock(hashtextextended('x_api_usage:scope:'||r.operation_id::text,0))
    or not pg_try_advisory_xact_lock(hashtextextended('x_api_usage:day:'||v_day,0)) then raise exception 'home_reserve_uncertain'; end if;
  if a.generation is distinct from p_generation or a.invocation_token is distinct from p_token or a.expires_at<=clock_timestamp()
    or a.invocation_state not in ('scheduled','running') or r.generation<>a.generation or r.lease_token is distinct from p_lease
    or r.revision is distinct from p_revision or r.step->>'leaseExpiresAt' is null or (r.step->>'leaseExpiresAt')::timestamptz<=clock_timestamp()
  then return jsonb_build_object('kind','stale'); end if;
  if exists(select 1 from public.home_source_reservations where operation_id=r.operation_id and page_index=p_page_index)
    then return jsonb_build_object('kind','joined'); end if;
  if r.checkpoint is null or (r.step->>'invocationSettled')::boolean then return jsonb_build_object('kind','stale'); end if;
  if p_page_index=0 then
    if r.step->'dispatch'->>'state'<>'not_dispatched' or exists(select 1 from public.x_api_usage where scope_id=r.operation_id::text)
      then return jsonb_build_object('kind','joined'); end if;
  else
    select * into previous from public.home_source_reservations where operation_id=r.operation_id and page_index=p_page_index-1;
    if not found or r.step->'dispatch'->>'state'<>'succeeded' or r.step->'dispatch'->>'admissionReceiptId'<>previous.usage_id::text
      or not exists(select 1 from public.x_api_usage where id=previous.usage_id and outcome='ok')
      then return jsonb_build_object('kind','stale'); end if;
  end if;
  if a.generation>0 and not exists(select 1 from jsonb_array_elements(a.admitted_work) w
    where w->>'stepId'=r.id::text and w->>'operationId'=r.operation_id::text) then return jsonb_build_object('kind','stale'); end if;
  admission:=public.x_api_reserve_usage('twitterapi',p_op,'home_niche',s.workspace_id,s.user_id,s.x_account_id,r.operation_id::text,
    p_page_index+1,p_estimated_credits,p_estimate_basis,p_basis_ref,p_cap,null,null);
  if admission->>'kind'='pause' then return admission; end if;
  usage:=(admission->>'id')::uuid;
  insert into public.home_source_reservations(operation_id,scope_id,page_index,usage_id,acknowledged_revision)
    values(r.operation_id,s.id,p_page_index,usage,r.revision);
  return jsonb_build_object('kind','reserved','id',usage);
end $$;

create or replace function public.home_admit_retry(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; work jsonb:='[]'; n timestamptz;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  if not found or s.current_attempt_id is distinct from a.id then return jsonb_build_object('disposition','rejected','reason','not_current'); end if;
  n:=clock_timestamp();
  if a.invocation_state in ('scheduled','running') and a.expires_at>n then return jsonb_build_object('disposition','joined'); end if;
  for r in select * from public.home_source_steps where attempt_id=a.id and scope_id=s.id order by source,id for update loop
    if r.source='niche' and r.step->'dispatch'->>'state'='not_dispatched'
      and not (r.step->>'invocationSettled')::boolean and ((r.step->>'leaseExpiresAt')::timestamptz<=n
        or (r.step->>'status'='unavailable' and (r.step->>'retryable')::boolean))
      and not exists(select 1 from public.x_api_usage where scope_id=r.operation_id::text)
      and not exists(select 1 from public.home_source_reservations where operation_id=r.operation_id)
    then work:=work||jsonb_build_array(jsonb_build_object('stepId',r.id,'operationId',r.operation_id,'revision',r.revision,'proof','feeds_all_operation_zero')); end if;
  end loop;
  if jsonb_array_length(work)=0 then return jsonb_build_object('disposition','rejected','reason','not_retryable'); end if;
  n:=clock_timestamp();
  update public.home_attempts set generation=generation+1,invocation_token=gen_random_uuid(),scheduled_at=n,
    expires_at=n+interval '330 seconds',invocation_state='scheduled',admitted_work=work,revision=revision+1 where id=a.id returning * into a;
  return jsonb_build_object('disposition','admitted','attemptId',a.id,'generation',a.generation,'invocationToken',a.invocation_token);
end $$;

create or replace function public.x_analytics_initial_evidence(p_workspace uuid,p_x text) returns jsonb
language sql stable security definer set search_path='' as $$
  with initial as materialized(select * from public.x_collection_coverage where workspace_id=p_workspace and x_user_id=p_x and job='initial' and range_key=''),
  usage as materialized(select u.* from public.x_api_usage u join initial c on u.scope_id::text=c.checkpoint->>'runId'
    where u.workspace_id=p_workspace and u.x_account_id=p_x and u.feature='x_analytics_initial')
  select jsonb_build_object('dbNow',clock_timestamp(),'coverage',public.x_analytics_coverage(p_workspace,p_x),
    'connected',exists(select 1 from public.social_accounts where workspace_id=p_workspace and platform='x' and disconnected_at is null and meta->>'xUserId'=p_x),
    'initial',(select jsonb_build_object('status',status,'code',code,'updatedAt',updated_at,'deadlineAt',deadline_at,
      'leaseLive',status='collecting' and deadline_at>clock_timestamp(),'epoch',checkpoint->'epoch','runId',checkpoint->'runId',
      'pages',checkpoint->'pages','cursor',checkpoint->'cursor','runStored',checkpoint->'runStored','lastSuccessAt',last_success_at) from initial),
    'usageCount',(select count(*) from usage),'usage',coalesce((select jsonb_agg(v.row) from(select jsonb_build_object(
      'id',id::text,'runId',scope_id,'outcome',outcome,'op',op,'createdAt',created_at) as row from usage order by created_at desc,id desc limit 1)v),'[]'::jsonb));
$$;

create or replace function public.home_reconcile_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_step uuid,p_source text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; d jsonb; receipt public.home_local_receipts;
  u public.x_api_usage; page jsonb; survivors integer; side public.home_source_reservations;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  if not found or s.current_attempt_id is distinct from a.id then raise exception 'home_not_found'; end if;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source for update;
  if not found then raise exception 'home_not_found'; end if;
  if a.expires_at>clock_timestamp() and a.invocation_state in ('scheduled','running') then return private.home_source_lease(s,a,r); end if;
  d:=r.step->'dispatch'; page:=r.checkpoint;
  if r.source in ('own','mentions') then
    select * into receipt from public.home_local_receipts where scope_id=s.id and operation_id=r.operation_id and source_step_id=r.id
      and domain='source_read' and request_id::text=d->>'requestId' and id::text=d->>'admissionReceiptId';
    if found and receipt.completed_at is not null and receipt.result is not null then
      page:=receipt.result;
      d:=page->'step'->'dispatch';
      r.step:=page->'step';
    elsif d->>'state'='unknown' then
      d:=d||jsonb_build_object('outcome','expired_lease');
      r.step:=r.step||jsonb_build_object('dispatch',d,'status','failed_unreconciled','retryable',false,'pauseReason',null);
    elsif d->>'state'='succeeded' and page is null then
      r.step:=r.step||jsonb_build_object('status','error','retryable',false,'pauseReason',null,'invocationSettled',false);
    end if;
  else
    survivors:=coalesce(jsonb_array_length(page->'candidates'),0);
    if exists(select 1 from public.x_api_usage f where f.scope_id=r.operation_id::text
      and not exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id and b.usage_id=f.id)) then
      select * into u from public.x_api_usage where scope_id=r.operation_id::text order by created_at desc,id limit 1;
      d:=jsonb_build_object('state','unknown','outcome','failed','requestId',r.operation_id,'admissionReceiptId',u.id::text);
      r.step:=r.step||jsonb_build_object('dispatch',d,'status','failed_unreconciled','retryable',false,'pauseReason',null);
    else
      select * into side from public.home_source_reservations where operation_id=r.operation_id order by page_index desc limit 1;
      if found then
        select * into u from public.x_api_usage where id=side.usage_id and workspace_id=s.workspace_id
          and user_id=s.user_id and x_account_id=s.x_account_id and scope_id=r.operation_id::text and op='advanced_search';
        if not found or u.outcome='reserved' then
          d:=jsonb_build_object('state','unknown','outcome','expired_lease','requestId',r.operation_id,'admissionReceiptId',side.usage_id::text);
          r.step:=r.step||jsonb_build_object('dispatch',d,'status','failed_unreconciled','retryable',false,'pauseReason',null);
        elsif u.outcome='ok' and (d->>'state'<>'succeeded' or d->>'admissionReceiptId'<>u.id::text) then
          d:=jsonb_build_object('state','succeeded','requestId',r.operation_id,'admissionReceiptId',u.id::text);
          r.step:=r.step||jsonb_build_object('dispatch',d,'cursor',null,'hasMore',false,'providerEnd',false,
            'status',case when survivors>0 then 'partial' else 'error' end,'invocationSettled',survivors>0,'retryable',false,'pauseReason',null);
          if page is not null then page:=jsonb_set(page,'{coverage}',(page->'coverage')||jsonb_build_object('cursor',null,'hasMore',false)); end if;
        elsif u.outcome='failed' then
          d:=jsonb_build_object('state','dispatched_failed','requestId',r.operation_id,'admissionReceiptId',u.id::text,'failureRetryEvidenceId',null);
          r.step:=r.step||jsonb_build_object('dispatch',d,'status','error','retryable',false,'pauseReason',null,'invocationSettled',false);
        elsif d->>'state'='succeeded' and not (r.step->>'invocationSettled')::boolean then
          r.step:=r.step||jsonb_build_object('status',case when survivors>0 then 'partial' else 'error' end,'invocationSettled',survivors>0,'retryable',false,'pauseReason',null);
        end if;
      elsif d->>'state'='not_dispatched' then
        r.step:=r.step||jsonb_build_object('status','unavailable','retryable',true,'pauseReason',null);
      elsif d->>'state'='succeeded' and not (r.step->>'invocationSettled')::boolean then
        r.step:=r.step||jsonb_build_object('status',case when survivors>0 then 'partial' else 'error' end,'invocationSettled',survivors>0,'retryable',false,'pauseReason',null);
      else
        r.step:=r.step||jsonb_build_object('status','failed_unreconciled','dispatch',d||jsonb_build_object('outcome','expired_lease'),'retryable',false,'pauseReason',null);
      end if;
    end if;
  end if;
  if page is not null then page:=jsonb_set(page,'{step}',r.step); end if;
  update public.home_source_steps set step=r.step,checkpoint=page,revision=revision+1 where id=r.id returning * into r;
  update public.home_attempts set invocation_state='failed',status='failed' where id=a.id and invocation_state in ('scheduled','running');
  return private.home_source_lease(s,a,r);
end $$;

create or replace function public.home_settle_niche_none(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,p_step uuid,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; receipt uuid; request uuid:=gen_random_uuid();
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='niche' for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.step->'dispatch'->>'state'<>'not_dispatched' then return private.home_source_lease(s,a,r); end if;
  if r.discovery->>'normalizedQuery' is distinct from '' or p_page->'candidates'<>'[]'::jsonb
    or r.generation<>a.generation or exists(select 1 from public.x_api_usage where scope_id=r.operation_id::text)
    then raise exception 'home_not_settled_empty'; end if;
  insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,source_step_id,completed_at)
    values(s.id,r.operation_id,request,'source_read',r.id,clock_timestamp()) returning id into receipt;
  r.step:=r.step||jsonb_build_object('dispatch',jsonb_build_object('state','succeeded','requestId',request,'admissionReceiptId',receipt::text),
    'status','ready','retryable',false,'pauseReason',null,'invocationSettled',true,'providerEnd',false);
  p_page:=jsonb_set(p_page,'{step}',r.step);
  update public.home_local_receipts set result=p_page where id=receipt;
  update public.home_source_steps set step=r.step,checkpoint=p_page,revision=revision+1 where id=r.id returning * into r;
  return private.home_source_lease(s,a,r,true);
end $$;

create or replace function public.x_analytics_purge_scope(p_workspace uuid, p_x text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_retire timestamptz;
  v_rows bigint := 0;
  v_n bigint;
begin
  perform 1 from public.workspaces where id = p_workspace for update;
  if not found then return jsonb_build_object('purged', false, 'reason', 'no_workspace'); end if;
  v_now := clock_timestamp();
  select max(e.at) into v_retire
    from public.x_analytics_disconnects d
    join public.x_account_connection_events e on e.social_account_id = d.social_account_id and e.kind = 'retire'
    where d.workspace_id = p_workspace and d.x_user_id = p_x;
  if v_retire is null then return jsonb_build_object('purged', false, 'reason', 'no_marker'); end if;
  if v_retire >= v_now - interval '90 days' then
    return jsonb_build_object('purged', false, 'reason', 'not_due');
  end if;
  if exists (select 1 from public.x_account_connection_events e
      where e.workspace_id = p_workspace and e.x_user_id = p_x and e.kind = 'connect' and e.at > v_retire) then
    return jsonb_build_object('purged', false, 'reason', 'reconnected');
  end if;
  if exists (select 1 from public.social_accounts s
      where s.workspace_id = p_workspace and s.platform = 'x' and s.disconnected_at is null and s.meta->>'xUserId' = p_x) then
    return jsonb_build_object('purged', false, 'reason', 'connected');
  end if;

  delete from public.x_post_metric_snapshots where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_own_posts where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_profile_snapshots where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_own_post_corpus where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_collection_coverage where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_api_usage where workspace_id = p_workspace and x_account_id = p_x and feature like 'x_analytics_%';
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_account_daily_csv_versions where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_account_daily_csv where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_csv_imports where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_analytics_disconnects where workspace_id = p_workspace and x_user_id = p_x;
  return jsonb_build_object('purged', true, 'rows', v_rows);
end $$;

create or replace function public.feeds_reserve_provider_usage(p_workspace_id uuid,p_user_id uuid,p_x_account_id text,
  p_request_id text,p_op text,p_day text,p_estimated_credits integer,p_estimate_basis text,p_basis_ref text,p_cap numeric)
returns uuid language plpgsql security invoker set search_path='' as $$
declare admission jsonb;
begin
  admission:=public.x_api_reserve_usage('twitterapi',p_op,'feeds',p_workspace_id,p_user_id,p_x_account_id,
    p_request_id,1,p_estimated_credits,p_estimate_basis,p_basis_ref,p_cap,null,null);
  return case when admission->>'kind'='reserved' then (admission->>'id')::uuid else null end;
end $$;

create function public.replies_preserve_author_identity()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  new.username := case when nullif(btrim(new.username), '') is not null then new.username end;
  new.name := case when nullif(btrim(new.name), '') is not null then new.name end;
  new.avatar_url := case when nullif(btrim(new.avatar_url), '') is not null then new.avatar_url end;
  if tg_op = 'UPDATE' then
    new.username := coalesce(new.username, case when nullif(btrim(old.username), '') is not null then old.username end);
    new.name := coalesce(new.name, case when nullif(btrim(old.name), '') is not null then old.name end);
    new.avatar_url := coalesce(new.avatar_url, case when nullif(btrim(old.avatar_url), '') is not null then old.avatar_url end);
    new.followers_count := coalesce(new.followers_count, old.followers_count);
    new.verified := coalesce(new.verified, old.verified);
  end if;
  if new.username is not null and new.name is not null and new.avatar_url is not null then
    new.identity_state := 'loaded';
  elsif new.identity_state = 'loaded' then
    new.identity_state := 'unavailable';
  end if;
  return new;
end $$;
revoke all on function public.replies_preserve_author_identity() from public, anon, authenticated;
grant execute on function public.replies_preserve_author_identity() to service_role;
create trigger replies_preserve_author_identity before insert or update on public.replies_authors
for each row execute function public.replies_preserve_author_identity();

create function public.replies_claim_identity_lookup(p_workspace_id uuid,p_user_id uuid,p_x_account_id text,
  p_author_ids text[],p_now timestamptz,p_retry_seconds integer)
returns setof text language sql security invoker set search_path='' as $$
  insert into public.replies_authors as cached
    (workspace_id,user_id,x_account_id,author_id,identity_state,fetched_at,updated_at)
  select p_workspace_id,p_user_id,p_x_account_id,author_id,'loading',p_now,p_now
    from (select distinct unnest(p_author_ids) as author_id) requested
  on conflict (workspace_id,user_id,x_account_id,author_id) do update
    set identity_state='loading',fetched_at=p_now,updated_at=p_now
    where (nullif(btrim(cached.username),'') is null or nullif(btrim(cached.name),'') is null
      or nullif(btrim(cached.avatar_url),'') is null)
      and (cached.fetched_at is null or cached.fetched_at <= p_now-make_interval(secs=>p_retry_seconds))
  returning cached.author_id;
$$;
revoke all on function public.replies_claim_identity_lookup(uuid,uuid,text,text[],timestamptz,integer) from public,anon,authenticated;
grant execute on function public.replies_claim_identity_lookup(uuid,uuid,text,text[],timestamptz,integer) to service_role;
