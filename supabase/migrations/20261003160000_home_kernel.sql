begin;

create table public.home_scopes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_account_id text not null check (x_account_id ~ '^[1-9][0-9]*$'),
  greatest_local_day date, current_attempt_id uuid, next_position bigint not null default 0,
  unique(user_id, workspace_id, x_account_id)
);
create table public.home_attempts (
  id uuid primary key default gen_random_uuid(),
  scope_id uuid not null references public.home_scopes(id) on delete cascade,
  local_day date not null, time_zone text not null, zone_source text not null check(zone_source in ('queue','browser_hint')),
  opened_at timestamptz not null, ends_at timestamptz not null check(ends_at > opened_at),
  entry_scheduled_at timestamptz not null, entry_expires_at timestamptz not null,
  generation integer not null default 0 check(generation >= 0), invocation_token uuid not null,
  scheduled_at timestamptz not null, expires_at timestamptz not null,
  invocation_state text not null check(invocation_state in ('scheduled','running','complete','failed')),
  composer_project_id uuid, -- immutable nullable provenance, intentionally NOT a project FK
  admitted_work jsonb not null default '[]', status text not null default 'pending', revision integer not null default 0,
  unique(scope_id, local_day), unique(id, scope_id)
);
create table public.home_source_steps (
  id uuid primary key, scope_id uuid not null references public.home_scopes(id) on delete cascade,
  attempt_id uuid not null, source text not null check(source in ('own','mentions','niche')),
  operation_id uuid not null unique default gen_random_uuid(), revision integer not null default 0,
  generation integer not null, lease_token uuid not null default gen_random_uuid(),
  discovery jsonb, step jsonb not null, checkpoint jsonb, selection text[], ranked_snapshot text[],
  admission_selection text[],
  foreign key(attempt_id,scope_id) references public.home_attempts(id,scope_id) on delete cascade,
  unique(attempt_id,source,id), unique(operation_id,scope_id), unique(id,scope_id)
);
create table public.home_local_receipts (
  id uuid primary key default gen_random_uuid(), scope_id uuid not null references public.home_scopes(id) on delete cascade,
  operation_id uuid not null, request_id uuid not null, domain text not null check(domain in ('source_read','preparation_storage')),
  source_step_id uuid, completed_at timestamptz, result jsonb,
  foreign key(source_step_id,scope_id) references public.home_source_steps(id,scope_id) on delete cascade,
  unique(operation_id,domain), unique(id,scope_id)
);
create table public.home_source_reservations (
  operation_id uuid not null, scope_id uuid not null references public.home_scopes(id) on delete cascade,
  page_index integer not null check(page_index between 0 and 2),
  usage_id uuid not null,
  acknowledged_revision integer not null, created_at timestamptz not null default clock_timestamp(),
  foreign key(operation_id,scope_id) references public.home_source_steps(operation_id,scope_id) on delete cascade,
  primary key(operation_id,page_index), unique(usage_id)
);
create table public.home_own_recovery_intents (
  id uuid primary key default gen_random_uuid(), scope_id uuid not null references public.home_scopes(id) on delete cascade,
  source_step_id uuid not null, evidence_digest text not null, evidence jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  foreign key(source_step_id,scope_id) references public.home_source_steps(id,scope_id) on delete cascade,
  unique(scope_id,evidence_digest)
);
create table public.home_targets (
  id uuid primary key default gen_random_uuid(), scope_id uuid not null references public.home_scopes(id) on delete cascade,
  target_key text not null check(target_key ~ '^[a-f0-9]{64}$'), post_id text not null check(post_id ~ '^[1-9][0-9]*$'),
  kind text not null check(kind in ('reply','own')), source text not null check(source in ('mentions','niche','own')),
  attempt_id uuid not null, revision integer not null default 0, reservation_ordinal integer not null,
  capacity_active boolean not null default true, candidate jsonb not null,
  preparation_operation_id uuid not null unique default gen_random_uuid(), claim_id uuid not null unique default gen_random_uuid(),
  preparation jsonb, ready boolean not null default false,
  position bigint, first_shown_at timestamptz, handled_at timestamptz,
  handled_reason text check(handled_reason in ('dismissed','replied','draft_saved','expired')),
  foreign key(attempt_id,scope_id) references public.home_attempts(id,scope_id) on delete cascade,
  unique(scope_id,target_key), unique(scope_id,post_id), unique(id,scope_id),
  check((position is null) = (first_shown_at is null)),
  check((handled_at is null) = (handled_reason is null)),
  check((kind='own')=(source='own'))
);
create table public.home_draft_refs (
  id uuid primary key default gen_random_uuid(), scope_id uuid not null references public.home_scopes(id) on delete cascade,
  card_id uuid not null, variant integer not null check(variant between 1 and 3),
  revision integer not null default 0, text text not null default '', manual boolean not null default false,
  native_request_id uuid, composer_project_id uuid, bound_post_id uuid, normalized_create_digest text,
  foreign key(card_id,scope_id) references public.home_targets(id,scope_id) on delete cascade,
  unique(card_id,variant), unique(id,scope_id)
);
create table public.home_preparation_slots (
  scope_id uuid not null references public.home_scopes(id) on delete cascade, card_id uuid not null,
  slot integer not null check(slot between 1 and 3), revision integer not null default 0,
  generation integer not null, request_id uuid not null default gen_random_uuid(),
  local_receipt_id uuid not null, dispatch jsonb not null default '{"state":"not_dispatched"}', text text,
  original_inputs jsonb not null, payload_fingerprint text not null check(payload_fingerprint ~ '^[a-f0-9]{64}$'),
  operation_receipt_id text, admission_receipt_id text, request_record_id uuid,
  foreign key(card_id,scope_id) references public.home_targets(id,scope_id) on delete cascade,
  foreign key(local_receipt_id,scope_id) references public.home_local_receipts(id,scope_id) on delete cascade,
  primary key(card_id,slot)
);

create function private.home_scope(p_user uuid,p_workspace uuid,p_x text,p_create boolean default false)
returns public.home_scopes language plpgsql security definer set search_path='' as $$
declare r public.home_scopes;
begin
  if not exists(select 1 from public.workspaces w join public.workspace_members m on m.workspace_id=w.id
    where w.id=p_workspace and w.owner_id=p_user and m.user_id=p_user)
    or not exists(select 1 from public.social_accounts a where a.workspace_id=p_workspace and a.platform='x'
      and a.disconnected_at is null and a.meta->>'xUserId'=p_x)
  then raise exception 'home_not_found'; end if;
  if p_create then
    insert into public.home_scopes(user_id,workspace_id,x_account_id) values(p_user,p_workspace,p_x) on conflict do nothing;
  end if;
  select * into r from public.home_scopes where user_id=p_user and workspace_id=p_workspace and x_account_id=p_x for update;
  if not found then raise exception 'home_not_found'; end if;
  return r;
end $$;

create function private.home_invocation_expired(p_expires_at timestamptz,p_now timestamptz)
returns boolean language sql immutable set search_path='' as $$
  select p_expires_at<=p_now;
$$;
create function private.home_card_expired(p_first_shown_at timestamptz,p_now timestamptz)
returns boolean language sql immutable set search_path='' as $$
  select p_first_shown_at<=p_now-interval '72 hours';
$$;

create function private.home_owned_attempt(p_scope public.home_scopes,p_attempt uuid,p_generation integer,p_token uuid)
returns public.home_attempts language plpgsql security definer set search_path='' as $$
declare a public.home_attempts;
begin
  select * into a from public.home_attempts where id=p_attempt and scope_id=p_scope.id for update;
  if not found or p_scope.current_attempt_id is distinct from a.id then raise exception 'home_not_found'; end if;
  if a.generation is distinct from p_generation or a.invocation_token is distinct from p_token
    or private.home_invocation_expired(a.expires_at,clock_timestamp()) or a.invocation_state not in ('scheduled','running')
  then raise exception 'home_stale_owner'; end if;
  return a;
end $$;

create function private.home_day_end(p_now timestamptz,p_zone text) returns timestamptz
language plpgsql immutable set search_path='' as $$
declare lo timestamptz:=p_now; hi timestamptz:=p_now; mid timestamptz; d date:=(p_now at time zone p_zone)::date;
begin
  loop hi:=hi+interval '1 hour'; exit when (hi at time zone p_zone)::date>d; end loop;
  lo:=hi-interval '1 hour';
  while hi-lo>interval '1 microsecond' loop
    mid:=lo+(hi-lo)/2;
    if (mid at time zone p_zone)::date>d then hi:=mid; else lo:=mid; end if;
  end loop;
  return hi;
end $$;

create function public.home_admit_entry(p_user uuid,p_workspace uuid,p_x text,p_zone text,p_zone_source text,p_project uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; n timestamptz; d date; t public.home_targets; pos bigint;
begin
  s:=private.home_scope(p_user,p_workspace,p_x,true);
  if p_project is not null and not exists(select 1 from public.projects p join public.workspace_members m on m.workspace_id=p.workspace_id
    where p.id=p_project and p.workspace_id=p_workspace and m.user_id=p_user) then raise exception 'home_project_unavailable'; end if;
  if p_project is null and exists(select 1 from public.projects p join public.workspace_members m on m.workspace_id=p.workspace_id
    where p.workspace_id=p_workspace and m.user_id=p_user) then raise exception 'home_project_unavailable'; end if;
  if p_zone_source not in ('queue','browser_hint') or p_zone is null then raise exception 'home_invalid_zone'; end if;
  n:=clock_timestamp(); d:=(n at time zone p_zone)::date;
  if s.current_attempt_id is not null then
    select * into a from public.home_attempts where id=s.current_attempt_id and scope_id=s.id for update;
  end if;
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  update public.home_targets set handled_at=n,handled_reason='expired',capacity_active=false,revision=revision+1
    where scope_id=s.id and handled_at is null and private.home_card_expired(first_shown_at,n);
  pos:=s.next_position;
  for t in select * from public.home_targets where scope_id=s.id and handled_at is null and ready and position is null
    order by attempt_id,reservation_ordinal,target_key loop
    if (select count(*) from public.home_targets where scope_id=s.id and handled_at is null and position is not null)>=10
      or (t.kind='own' and (select count(*) from public.home_targets where scope_id=s.id and kind='own' and handled_at is null and position is not null)>=2)
    then continue; end if;
    update public.home_targets set position=pos,first_shown_at=n,revision=revision+1 where id=t.id;
    pos:=pos+1;
  end loop;
  update public.home_scopes set next_position=pos where id=s.id;
  if a.id is not null and (n<a.ends_at or d<=s.greatest_local_day) then
    return jsonb_build_object('disposition','joined','attemptId',a.id);
  end if;
  insert into public.home_attempts(scope_id,local_day,time_zone,zone_source,opened_at,ends_at,
    entry_scheduled_at,entry_expires_at,invocation_token,scheduled_at,expires_at,invocation_state,composer_project_id)
  values(s.id,d,p_zone,p_zone_source,n,private.home_day_end(n,p_zone),n,n+interval '330 seconds',gen_random_uuid(),n,n+interval '330 seconds','scheduled',p_project)
  returning * into a;
  update public.home_scopes set current_attempt_id=a.id,greatest_local_day=d where id=s.id;
  return jsonb_build_object('disposition','admitted','attemptId',a.id,'generation',a.generation,'invocationToken',a.invocation_token);
end $$;

create function public.home_invocation_transition(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,p_state text)
returns boolean language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  if p_state not in ('running','complete','failed') then raise exception 'home_invalid_state'; end if;
  if p_state='running' and a.invocation_state<>'scheduled' then return false; end if;
  update public.home_attempts set invocation_state=p_state,revision=revision+1 where id=a.id;
  return true;
exception when raise_exception then
  if sqlerrm='home_stale_owner' then return false; end if; raise;
end $$;

create function private.home_source_lease(s public.home_scopes,a public.home_attempts,r public.home_source_steps,p_claimed boolean default false)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('scope',jsonb_build_object('userId',s.user_id,'workspaceId',s.workspace_id,'xAccountId',s.x_account_id),
    'attemptId',a.id,'source',r.source,'stepId',r.id,'revision',r.revision,'step',r.step,'checkpoint',r.checkpoint,
    'disposition',case when p_claimed then 'claimed' when r.step->>'status'='failed_unreconciled' then 'failed_unreconciled'
      when r.checkpoint is not null and (r.step->>'invocationSettled')::boolean then 'checkpoint' else 'joined' end,
    'leaseToken',case when p_claimed then r.lease_token else null end);
$$;

create function public.home_claim_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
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
      and not exists(select 1 from public.feeds_provider_usage u where u.request_id=r.operation_id::text)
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

create function public.home_read_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_step uuid,p_source text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps;
begin
  select * into s from public.home_scopes where user_id=p_user and workspace_id=p_workspace and x_account_id=p_x;
  if not found or s.current_attempt_id is distinct from p_attempt then raise exception 'home_not_found'; end if;
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source;
  if not found then return null; end if;
  return private.home_source_lease(s,a,r);
end $$;

create function public.home_checkpoint_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_source text,p_revision integer,p_lease uuid,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; d jsonb:=p_page->'step'->'dispatch'; receipt public.home_local_receipts;
  reservation public.home_source_reservations; usage public.feeds_provider_usage; previous_index integer;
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
      select * into usage from public.feeds_provider_usage where id=reservation.usage_id and request_id=r.operation_id::text
        and request_id=d->>'requestId' and workspace_id=s.workspace_id and user_id=s.user_id and x_account_id=s.x_account_id;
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
  elsif exists(select 1 from public.feeds_provider_usage u where u.request_id=r.operation_id::text)
    or r.step->'dispatch'->>'state'<>'not_dispatched' then raise exception 'home_paid_fenced'; end if;
  update public.home_source_steps set checkpoint=p_page,step=p_page->'step',revision=revision+1 where id=r.id returning * into r;
  return private.home_source_lease(s,a,r,true);
end $$;

create function public.home_reserve_feeds_search(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_operation uuid,p_revision integer,p_lease uuid,p_page_index integer,p_op text,p_day text,
  p_estimated_credits integer,p_estimate_basis text,p_basis_ref text,p_cap numeric)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; usage uuid; previous public.home_source_reservations;
begin
  if p_op is distinct from 'advanced_search' or p_page_index is null or p_page_index not between 0 and 2
    or p_day is null or p_day !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or to_char(p_day::date,'YYYY-MM-DD')<>p_day
    or p_estimated_credits is distinct from 300 or p_estimate_basis is distinct from 'pilot_observed'
    or p_basis_ref is null or btrim(p_basis_ref)='' or (p_cap is not null and (p_cap<=0 or p_cap<>trunc(p_cap) or p_cap in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)))
    or p_basis_ref is distinct from 'feeds full-page reservation: 15 credits/row x 20 rows (INTEGRATION.md:7)'
  then raise exception 'home_invalid_reservation'; end if;
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='niche' for update;
  if not found or s.current_attempt_id is distinct from a.id or r.operation_id is distinct from p_operation then return jsonb_build_object('kind','stale'); end if;
  if not pg_try_advisory_xact_lock(hashtextextended('feeds_provider_usage:'||p_day,0)) then raise exception 'home_reserve_uncertain'; end if;
  if a.generation is distinct from p_generation or a.invocation_token is distinct from p_token or a.expires_at<=clock_timestamp()
    or a.invocation_state not in ('scheduled','running') or r.generation<>a.generation or r.lease_token is distinct from p_lease
    or r.revision is distinct from p_revision or r.step->>'leaseExpiresAt' is null or (r.step->>'leaseExpiresAt')::timestamptz<=clock_timestamp()
  then return jsonb_build_object('kind','stale'); end if;
  if exists(select 1 from public.home_source_reservations where operation_id=r.operation_id and page_index=p_page_index)
    then return jsonb_build_object('kind','joined'); end if;
  if r.checkpoint is null or (r.step->>'invocationSettled')::boolean then return jsonb_build_object('kind','stale'); end if;
  if p_page_index=0 then
    if r.step->'dispatch'->>'state'<>'not_dispatched' or exists(select 1 from public.feeds_provider_usage where request_id=r.operation_id::text)
      then return jsonb_build_object('kind','joined'); end if;
  else
    select * into previous from public.home_source_reservations where operation_id=r.operation_id and page_index=p_page_index-1;
    if not found or r.step->'dispatch'->>'state'<>'succeeded' or r.step->'dispatch'->>'admissionReceiptId'<>previous.usage_id::text
      or not exists(select 1 from public.feeds_provider_usage where id=previous.usage_id and outcome='ok')
      then return jsonb_build_object('kind','stale'); end if;
  end if;
  if a.generation>0 and not exists(select 1 from jsonb_array_elements(a.admitted_work) w
    where w->>'stepId'=r.id::text and w->>'operationId'=r.operation_id::text) then return jsonb_build_object('kind','stale'); end if;
  usage:=public.feeds_reserve_provider_usage(s.workspace_id,s.user_id,s.x_account_id,r.operation_id::text,
    p_op,p_day,p_estimated_credits,p_estimate_basis,p_basis_ref,p_cap);
  if usage is null then return jsonb_build_object('kind','pause','reason','daily_credit_cap'); end if;
  insert into public.home_source_reservations(operation_id,scope_id,page_index,usage_id,acknowledged_revision)
    values(r.operation_id,s.id,p_page_index,usage,r.revision);
  return jsonb_build_object('kind','reserved','id',usage);
end $$;

create function public.home_admit_retry(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid)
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
      and not exists(select 1 from public.feeds_provider_usage where request_id=r.operation_id::text)
      and not exists(select 1 from public.home_source_reservations where operation_id=r.operation_id)
    then work:=work||jsonb_build_array(jsonb_build_object('stepId',r.id,'operationId',r.operation_id,'revision',r.revision,'proof','feeds_all_operation_zero')); end if;
  end loop;
  if jsonb_array_length(work)=0 then return jsonb_build_object('disposition','rejected','reason','not_retryable'); end if;
  n:=clock_timestamp();
  update public.home_attempts set generation=generation+1,invocation_token=gen_random_uuid(),scheduled_at=n,
    expires_at=n+interval '330 seconds',invocation_state='scheduled',admitted_work=work,revision=revision+1 where id=a.id returning * into a;
  return jsonb_build_object('disposition','admitted','attemptId',a.id,'generation',a.generation,'invocationToken',a.invocation_token);
end $$;

create function public.x_analytics_loaded_metrics(p_workspace uuid,p_x text) returns jsonb
language sql stable security definer set search_path='' as $$
  with eligible as materialized(select post_id,kind,created_at from public.x_own_posts
    where workspace_id=p_workspace and x_user_id=p_x and kind in ('original','quote')),
  snapshots as materialized(select m.* from public.x_post_metric_snapshots m join eligible e on e.post_id=m.post_id
    where m.workspace_id=p_workspace and m.x_user_id=p_x),
  latest as(select distinct on(post_id) * from snapshots order by post_id,observed_at desc,run_id asc)
  select jsonb_build_object('rows',coalesce((select jsonb_agg(jsonb_build_object('postId',e.post_id,'kind',e.kind,'createdAt',e.created_at,
    'latest',case when l.post_id is null then null else jsonb_build_object('views',l.views,'likes',l.likes,'replies',l.replies,
      'reposts',l.reposts,'quotes',l.quotes,'bookmarks',l.bookmarks,'observedAt',l.observed_at) end) order by e.post_id collate "C")
      from eligible e left join latest l using(post_id)),'[]'::jsonb),
    'coverage',public.x_analytics_coverage(p_workspace,p_x),
    'dataStamp',coalesce((select corpus_version::text from public.x_own_post_corpus where workspace_id=p_workspace and x_user_id=p_x),'0')
      ||':'||(select count(*)::text from snapshots)||':'||coalesce((select (extract(epoch from max(observed_at))*1000000)::numeric(30,0)::text from snapshots),'0'));
$$;
create function public.x_analytics_initial_evidence(p_workspace uuid,p_x text) returns jsonb
language sql stable security definer set search_path='' as $$
  with initial as materialized(select * from public.x_collection_coverage where workspace_id=p_workspace and x_user_id=p_x and job='initial' and range_key=''),
  usage as materialized(select u.* from public.x_analytics_usage u join initial c on u.run_id::text=c.checkpoint->>'runId'
    where u.workspace_id=p_workspace and u.x_user_id=p_x and u.job='initial')
  select jsonb_build_object('dbNow',clock_timestamp(),'coverage',public.x_analytics_coverage(p_workspace,p_x),
    'connected',exists(select 1 from public.social_accounts where workspace_id=p_workspace and platform='x' and disconnected_at is null and meta->>'xUserId'=p_x),
    'initial',(select jsonb_build_object('status',status,'code',code,'updatedAt',updated_at,'deadlineAt',deadline_at,
      'leaseLive',status='collecting' and deadline_at>clock_timestamp(),'epoch',checkpoint->'epoch','runId',checkpoint->'runId',
      'pages',checkpoint->'pages','cursor',checkpoint->'cursor','runStored',checkpoint->'runStored','lastSuccessAt',last_success_at) from initial),
    'usageCount',(select count(*) from usage),'usage',coalesce((select jsonb_agg(v.row) from(select jsonb_build_object(
      'id',id::text,'runId',run_id,'outcome',outcome,'op',op,'createdAt',created_at) as row from usage order by created_at desc,id desc limit 1)v),'[]'::jsonb));
$$;

create function public.home_select_own_posts(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_lease uuid,p_ranked text[])
returns text[] language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; chosen text[]; available integer;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='own' for update;
  if not found or r.generation<>a.generation then raise exception 'home_not_found'; end if;
  if r.selection is not null then return r.selection; end if;
  if a.generation<>0 then raise exception 'home_retry_work_only'; end if;
  if p_lease is null or r.lease_token is distinct from p_lease or r.step->>'leaseExpiresAt' is null
    or (r.step->>'leaseExpiresAt')::timestamptz<=clock_timestamp() then raise exception 'home_stale_owner'; end if;
  if p_ranked is null or exists(select 1 from unnest(p_ranked) x where x is null or x !~ '^[1-9][0-9]*$')
    or cardinality(p_ranked)<>(select count(distinct x) from unnest(p_ranked)x) then raise exception 'home_invalid_selection'; end if;
  available:=least(2-(select count(*) from public.home_targets where scope_id=s.id and kind='own' and handled_at is null
    and (position is not null or (attempt_id=a.id and capacity_active))),
    10-(select count(*) from public.home_targets where scope_id=s.id and handled_at is null
      and (position is not null or (attempt_id=a.id and capacity_active))));
  select coalesce(array_agg(post_id order by ord),'{}') into chosen from (
    select x.post_id,x.ord from unnest(p_ranked) with ordinality x(post_id,ord)
    where not exists(select 1 from public.home_targets t where t.scope_id=s.id and t.post_id=x.post_id)
      and exists(select 1 from public.x_own_posts p where p.workspace_id=s.workspace_id and p.x_user_id=s.x_account_id
        and p.post_id=x.post_id and p.kind in ('original','quote'))
    order by x.ord limit greatest(0,available)
  ) eligible;
  update public.home_source_steps set ranked_snapshot=p_ranked,selection=chosen where id=r.id;
  return chosen;
end $$;

create function public.home_claim_own_recovery(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_revision integer,p_lease uuid,p_evidence jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; c public.x_collection_coverage;
  actual jsonb; i jsonb; previous jsonb; digest text; tuple text;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='own' for update;
  if not found or r.generation<>a.generation or r.revision is distinct from p_revision or r.lease_token is distinct from p_lease or a.generation<>0 then return false; end if;
  insert into public.x_own_post_corpus(workspace_id,x_user_id) values(s.workspace_id,s.x_account_id) on conflict do nothing;
  perform 1 from public.x_own_post_corpus where workspace_id=s.workspace_id and x_user_id=s.x_account_id for update;
  insert into public.x_collection_coverage(workspace_id,x_user_id,job,range_key) values(s.workspace_id,s.x_account_id,'initial','') on conflict do nothing;
  select * into c from public.x_collection_coverage where workspace_id=s.workspace_id and x_user_id=s.x_account_id and job='initial' and range_key='' for update;
  actual:=public.x_analytics_initial_evidence(s.workspace_id,s.x_account_id); i:=actual->'initial';
  if not (actual->>'connected')::boolean or coalesce((i->>'leaseLive')::boolean,false)
    or (i is distinct from p_evidence->'initial' and not (p_evidence->'initial'='null'::jsonb and c.status='not_started' and c.checkpoint='{}'::jsonb))
    or a.expires_at<=clock_timestamp() then return false; end if;
  select evidence->'initial' into previous from public.home_own_recovery_intents where scope_id=s.id order by created_at desc,id desc limit 1;
  if c.status='not_started' then
    if previous is not null or c.checkpoint<>'{}'::jsonb then return false; end if;
  elsif c.status='partial' and c.code='time_budget' and c.checkpoint->'params'='{"kind":"initial"}'::jsonb then
    if i->>'runId' is null or i->>'epoch' is null or i->>'cursor' is null
      or coalesce((i->>'pages')::integer,0)<=0 or coalesce((i->>'runStored')::integer,0)<=0 then return false; end if;
    if previous is not null and (i->>'runId' is distinct from previous->>'runId' or i->>'epoch' is distinct from previous->>'epoch'
      or (i->>'pages')::integer<=coalesce((previous->>'pages')::integer,0)
      or (i->>'runStored')::integer<=coalesce((previous->>'runStored')::integer,0)
      or i->>'cursor' is not distinct from previous->>'cursor') then return false; end if;
  else return false; end if;
  tuple:='["home-own-initial-recovery-v1",['||to_json(s.user_id::text)::text||','||to_json(s.workspace_id::text)::text||','
    ||to_json(s.x_account_id)::text||',"initial",'||coalesce(to_json(i->>'runId')::text,'null')||','
    ||coalesce(to_json(i->>'epoch')::text,'null')||','||coalesce(i->>'pages','null')||','
    ||coalesce(to_json(i->>'cursor')::text,'null')||','||coalesce(i->>'runStored','null')||']]';
  digest:=encode(sha256(convert_to(tuple,'UTF8')),'hex');
  insert into public.home_own_recovery_intents(scope_id,source_step_id,evidence_digest,evidence) values(s.id,r.id,digest,actual) on conflict do nothing;
  return found; -- Side intent deliberately NEVER increments source revision.
exception when raise_exception then
  if sqlerrm in ('home_stale_owner','home_not_found') then return false; end if; raise;
end $$;

create function public.home_reconcile_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_step uuid,p_source text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; d jsonb; receipt public.home_local_receipts;
  u public.feeds_provider_usage; page jsonb; survivors integer; side public.home_source_reservations;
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
    if exists(select 1 from public.feeds_provider_usage f where f.request_id=r.operation_id::text
      and not exists(select 1 from public.home_source_reservations b where b.operation_id=r.operation_id and b.usage_id=f.id)) then
      select * into u from public.feeds_provider_usage where request_id=r.operation_id::text order by created_at desc,id limit 1;
      d:=jsonb_build_object('state','unknown','outcome','failed','requestId',r.operation_id,'admissionReceiptId',u.id::text);
      r.step:=r.step||jsonb_build_object('dispatch',d,'status','failed_unreconciled','retryable',false,'pauseReason',null);
    else
      select * into side from public.home_source_reservations where operation_id=r.operation_id order by page_index desc limit 1;
      if found then
        select * into u from public.feeds_provider_usage where id=side.usage_id and workspace_id=s.workspace_id
          and user_id=s.user_id and x_account_id=s.x_account_id and request_id=r.operation_id::text and op='advanced_search';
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

create function public.home_expire_invocation(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  if not found or s.current_attempt_id is distinct from a.id then raise exception 'home_not_found'; end if;
  if not private.home_invocation_expired(a.expires_at,clock_timestamp()) or a.invocation_state not in ('scheduled','running') then return false; end if;
  update public.home_attempts set invocation_state='failed',status='failed',revision=revision+1 where id=a.id;
  return true; -- Never-started attempt keeps source rows absent; no fabricated coverage/receipt.
end $$;

create function public.home_settle_niche_none(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,p_step uuid,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; receipt uuid; request uuid:=gen_random_uuid();
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='niche' for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.step->'dispatch'->>'state'<>'not_dispatched' then return private.home_source_lease(s,a,r); end if;
  if r.discovery->>'normalizedQuery' is distinct from '' or p_page->'candidates'<>'[]'::jsonb
    or r.generation<>a.generation or exists(select 1 from public.feeds_provider_usage where request_id=r.operation_id::text)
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

create function public.home_claim_preparation_storage(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_candidate jsonb,p_slot_inputs jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; t public.home_targets;
  receipt uuid; item jsonb; post text; ordinal integer; maximum integer; available integer;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id for update;
  if not found then raise exception 'home_not_found'; end if;
  post:=case when p_candidate->>'source'='own' then p_candidate->'canonical'->>'postId' else p_candidate->'canonical'->>'id' end;
  if p_candidate->'scope'<>jsonb_build_object('userId',s.user_id,'workspaceId',s.workspace_id,'xAccountId',s.x_account_id)
    or p_candidate->>'source'<>r.source or post is null or post !~ '^[1-9][0-9]*$' then raise exception 'home_invalid_candidate'; end if;
  select * into t from public.home_targets where scope_id=s.id and target_key=p_candidate->>'targetKey' for update;
  if found then
    if t.handled_at is not null or t.kind is distinct from p_candidate->>'kind' or t.post_id is distinct from post then raise exception 'home_target_fenced'; end if;
    return jsonb_build_object('disposition','joined','card',to_jsonb(t),
      'slots',(select coalesce(jsonb_agg(to_jsonb(v) order by slot),'[]') from public.home_preparation_slots v where card_id=t.id));
  end if;
  if a.generation<>0 then raise exception 'home_retry_work_only'; end if;
  if (r.step->>'invocationSettled')::boolean is distinct from true or r.step->'dispatch'->>'state' is distinct from 'succeeded'
    or not exists(select 1 from jsonb_array_elements(r.checkpoint->'candidates') c where c=p_candidate)
    then raise exception 'home_source_not_settled'; end if;
  if exists(select 1 from public.home_targets where scope_id=s.id and post_id=post) then raise exception 'home_target_fenced'; end if;
  if r.source='own' and (r.selection is null or not (post=any(r.selection))) then raise exception 'home_invalid_selection'; end if;
  if r.source='niche' and p_candidate->'canonical'->'author'->>'id'=s.x_account_id then raise exception 'home_own_author'; end if;
  if (select count(*) from public.home_targets where scope_id=s.id and handled_at is null
      and (position is not null or (attempt_id=a.id and capacity_active)))>=10
    or (r.source='own' and (select count(*) from public.home_targets where scope_id=s.id and kind='own' and handled_at is null
      and (position is not null or (attempt_id=a.id and capacity_active)))>=2) then raise exception 'home_capacity'; end if;
  maximum:=case r.source when 'own' then 2 else 4 end;
  if r.source='niche' then
    maximum:=maximum+coalesce((select greatest(0,4-jsonb_array_length(checkpoint->'candidates')) from public.home_source_steps
      where scope_id=s.id and attempt_id=a.id and source='mentions' and (step->>'invocationSettled')::boolean limit 1),0);
  end if;
  if r.admission_selection is null then
    available:=least(maximum,10-(select count(*) from public.home_targets where scope_id=s.id and handled_at is null
      and (position is not null or (attempt_id=a.id and capacity_active))));
    if r.source='own' then
      available:=least(available,2-(select count(*) from public.home_targets where scope_id=s.id and kind='own' and handled_at is null
        and (position is not null or (attempt_id=a.id and capacity_active))));
    end if;
    select coalesce(array_agg(id order by ord),'{}') into r.admission_selection from (
      select case when r.source='own' then c->'canonical'->>'postId' else c->'canonical'->>'id' end as id,ord
      from jsonb_array_elements(r.checkpoint->'candidates') with ordinality v(c,ord)
      where not exists(select 1 from public.home_targets prior where prior.scope_id=s.id and prior.target_key=c->>'targetKey')
      order by ord limit greatest(0,available)
    ) selected;
    update public.home_source_steps set admission_selection=r.admission_selection where id=r.id;
  end if;
  if not (post=any(r.admission_selection)) then raise exception 'home_no_refill'; end if;
  if (select count(*) from public.home_targets where attempt_id=a.id and source=r.source)>=maximum then raise exception 'home_no_refill'; end if;
  if jsonb_typeof(p_slot_inputs)<>'array' or jsonb_array_length(p_slot_inputs)<>(case when r.source='own' then 3 else 1 end)
    then raise exception 'home_invalid_slots'; end if;
  ordinal:=(select count(*) from public.home_targets where attempt_id=a.id);
  insert into public.home_targets(scope_id,target_key,post_id,kind,source,attempt_id,reservation_ordinal,candidate)
    values(s.id,p_candidate->>'targetKey',post,p_candidate->>'kind',r.source,a.id,ordinal,p_candidate) returning * into t;
  insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,completed_at)
    values(s.id,t.preparation_operation_id,gen_random_uuid(),'preparation_storage',clock_timestamp()) returning id into receipt;
  for item in select value from jsonb_array_elements(p_slot_inputs) loop
    insert into public.home_draft_refs(scope_id,card_id,variant,composer_project_id)
      values(s.id,t.id,(item->>'slot')::integer,a.composer_project_id);
    insert into public.home_preparation_slots(scope_id,card_id,slot,generation,local_receipt_id,original_inputs,payload_fingerprint)
      values(s.id,t.id,(item->>'slot')::integer,a.generation,receipt,item->'inputs',item->>'payloadFingerprint');
  end loop;
  return jsonb_build_object('disposition','claimed','card',to_jsonb(t),'receiptDomain','preparation_storage','localReceiptId',receipt,
    'slots',(select jsonb_agg(to_jsonb(v) order by slot) from public.home_preparation_slots v where card_id=t.id));
end $$;

create function public.home_read_draft(p_user uuid,p_workspace uuid,p_x text,p_ref uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('draftRefId',r.id,'revision',r.revision,'text',r.text)
  from public.home_draft_refs r join public.home_scopes s on s.id=r.scope_id
  where s.user_id=p_user and s.workspace_id=p_workspace and s.x_account_id=p_x and r.id=p_ref;
$$;
create function public.home_patch_draft(p_user uuid,p_workspace uuid,p_x text,p_ref uuid,p_revision integer,p_text text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; t public.home_targets; r public.home_draft_refs;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select t0.* into t from public.home_targets t0 join public.home_draft_refs d on d.card_id=t0.id
    where d.id=p_ref and d.scope_id=s.id;
  if not found then raise exception 'home_not_found'; end if;
  select * into a from public.home_attempts where id=t.attempt_id and scope_id=s.id for update;
  select * into t from public.home_targets where id=t.id and scope_id=s.id for update;
  select * into r from public.home_draft_refs where id=p_ref and scope_id=s.id and card_id=t.id for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.revision is distinct from p_revision then raise exception 'home_stale_revision'; end if;
  if p_text is null then raise exception 'home_invalid_text'; end if;
  update public.home_draft_refs set text=p_text,manual=true,revision=revision+1 where id=r.id returning * into r;
  return jsonb_build_object('draftRefId',r.id,'revision',r.revision,'text',r.text);
end $$;
create function public.home_seed_draft(p_user uuid,p_workspace uuid,p_x text,p_ref uuid,p_revision integer,p_text text)
returns boolean language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; t public.home_targets; r public.home_draft_refs;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select t0.* into t from public.home_targets t0 join public.home_draft_refs d on d.card_id=t0.id where d.id=p_ref and d.scope_id=s.id;
  if not found then raise exception 'home_not_found'; end if;
  select * into a from public.home_attempts where id=t.attempt_id and scope_id=s.id for update;
  select * into t from public.home_targets where id=t.id and scope_id=s.id for update;
  select * into r from public.home_draft_refs where id=p_ref and scope_id=s.id and card_id=t.id for update;
  if not found or r.revision is distinct from p_revision or r.manual or r.native_request_id is not null then return false; end if;
  update public.home_draft_refs set text=p_text,revision=revision+1 where id=r.id;
  return true;
end $$;
create function public.home_dismiss_card(p_user uuid,p_workspace uuid,p_x text,p_card uuid,p_revision integer,p_kind text)
returns boolean language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; t public.home_targets;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into t from public.home_targets where id=p_card and scope_id=s.id;
  if not found then raise exception 'home_not_found'; end if;
  select * into a from public.home_attempts where id=t.attempt_id and scope_id=s.id for update;
  select * into t from public.home_targets where id=t.id and scope_id=s.id for update;
  if t.kind is distinct from p_kind or t.position is null then raise exception 'home_not_found'; end if;
  if t.revision is distinct from p_revision then raise exception 'home_stale_revision'; end if;
  if t.handled_at is not null then return false; end if;
  update public.home_targets set handled_at=clock_timestamp(),handled_reason='dismissed',capacity_active=false,revision=revision+1 where id=t.id;
  return true;
end $$;

create function public.home_save_composer_entry(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,
  p_parts jsonb,p_photos jsonb,p_title text,p_scratchpad text,p_thread_options jsonb,p_x_account_id text,p_home_ref uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; t public.home_targets; r public.home_draft_refs; result jsonb; digest text; live public.posts;
begin
  digest:=encode(sha256(convert_to(jsonb_build_array('home-composer-create-v1',p_parts,p_photos,p_title,p_scratchpad,p_thread_options)::text,'UTF8')),'hex');
  if p_home_ref is not null then
    select * into s from public.home_scopes where user_id=p_user_id and workspace_id=p_workspace_id and x_account_id=p_x_account_id for update;
    if found then
      select t0.* into t from public.home_targets t0 join public.home_draft_refs d on d.card_id=t0.id
        where d.id=p_home_ref and d.scope_id=s.id and t0.kind='own';
      if found then
        select * into a from public.home_attempts where id=t.attempt_id and scope_id=s.id for update;
        select * into t from public.home_targets where id=t.id and scope_id=s.id for update;
        select * into r from public.home_draft_refs where id=p_home_ref and scope_id=s.id and card_id=t.id for update;
      end if;
    end if;
  end if;
  if r.id is not null and (t.handled_at is null or t.handled_reason='draft_saved') and t.position is not null and r.composer_project_id is not null
    and r.composer_project_id=p_project_id
    and exists(select 1 from public.workspaces w where w.id=s.workspace_id and w.owner_id=s.user_id)
    and exists(select 1 from public.projects p join public.workspace_members m on m.workspace_id=p.workspace_id
      where p.id=r.composer_project_id and p.workspace_id=s.workspace_id and m.user_id=s.user_id)
    and exists(select 1 from public.social_accounts where workspace_id=s.workspace_id and platform='x'
      and disconnected_at is null and meta->>'xUserId'=s.x_account_id) then
    if r.bound_post_id is not null and r.normalized_create_digest=digest then
      select * into live from public.posts where id=r.bound_post_id and author_id=s.user_id
        and workspace_id=s.workspace_id and project_id=r.composer_project_id and composer_parts is not null for update;
      if found then return jsonb_build_object('postId',live.id,'revision',live.draft_revision); end if;
    end if;
    if r.bound_post_id is null and t.handled_at is null and not private.home_card_expired(t.first_shown_at,clock_timestamp()) then
      result:=public.save_composer_entry(p_user_id,p_workspace_id,p_project_id,null,null,p_parts,p_photos,p_title,p_scratchpad,p_thread_options);
      update public.home_draft_refs set bound_post_id=(result->>'postId')::uuid,normalized_create_digest=digest where id=r.id;
      update public.home_targets set handled_at=clock_timestamp(),handled_reason='draft_saved',capacity_active=false,revision=revision+1
        where id=t.id;
      return result;
    end if;
  end if;
  return public.save_composer_entry(p_user_id,p_workspace_id,p_project_id,null,null,p_parts,p_photos,p_title,p_scratchpad,p_thread_options);
end $$;

create function public.home_list_handled_ids(p_user uuid,p_workspace uuid,p_x text)
returns jsonb language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(t.post_id order by t.post_id collate "C"),'[]'::jsonb)
  from public.home_targets t join public.home_scopes s on s.id=t.scope_id
  where s.user_id=p_user and s.workspace_id=p_workspace and s.x_account_id=p_x and t.handled_at is not null;
$$;

create function public.home_lock_sponsored_claim(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_claim uuid,p_operation uuid,p_slot text,p_request uuid,p_payload_fingerprint text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; t public.home_targets; v public.home_preparation_slots; slot_number integer;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  select * into t from public.home_targets where scope_id=s.id and claim_id=p_claim and preparation_operation_id=p_operation for update;
  if not found or t.handled_at is not null or (t.attempt_id<>a.id and t.position is null) then raise exception 'home_target_fenced'; end if;
  slot_number:=case p_slot when 'reply' then 1 when 'own_1' then 1 when 'own_2' then 2 when 'own_3' then 3 else null end;
  if slot_number is null or (p_slot='reply')<>(t.kind='reply') then raise exception 'home_invalid_slot'; end if;
  select * into v from public.home_preparation_slots where scope_id=s.id and card_id=t.id and slot=slot_number for update;
  if not found or v.request_id is distinct from p_request or v.payload_fingerprint is distinct from p_payload_fingerprint
    then raise exception 'home_invalid_claim'; end if;
  if a.generation>0 and not exists(select 1 from jsonb_array_elements(a.admitted_work) w
    where w->>'homeClaimId'=t.claim_id::text and w->>'homeOperationId'=t.preparation_operation_id::text
      and w->>'slot'=p_slot and w->>'requestId'=v.request_id::text and w->>'payloadFingerprint'=v.payload_fingerprint
      and (w->>'revision')::integer=v.revision) then raise exception 'home_retry_work_only'; end if;
  if a.expires_at<=clock_timestamp() then raise exception 'home_stale_owner'; end if;
  return jsonb_build_object('disposition',case when v.dispatch->>'state'='succeeded' then 'replay'
    when v.dispatch->>'state'='not_dispatched' and v.admission_receipt_id is null then 'fresh' else 'joined' end,
    'scopeId',s.id,'cardId',t.id,'claimId',t.claim_id,'operationId',t.preparation_operation_id,
    'slot',p_slot,'requestId',v.request_id,'payloadFingerprint',v.payload_fingerprint,'revision',v.revision,
    'dispatch',v.dispatch,'operationReceiptId',v.operation_receipt_id,'admissionReceiptId',v.admission_receipt_id);
end $$;

create function public.home_commit_free_own_read(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_step uuid,p_revision integer,p_page jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; receipt public.home_local_receipts; d jsonb:=p_page->'step'->'dispatch';
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  if not found or s.current_attempt_id is distinct from a.id then raise exception 'home_not_found'; end if;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source='own' for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.revision is distinct from p_revision or (a.expires_at>clock_timestamp() and a.invocation_state in ('scheduled','running'))
    then return private.home_source_lease(s,a,r); end if;
  select * into receipt from public.home_local_receipts where scope_id=s.id and operation_id=r.operation_id and source_step_id=r.id
    and domain='source_read' and request_id::text=d->>'requestId' and id::text=d->>'admissionReceiptId';
  if not found or r.selection is null or p_page->>'source' is distinct from 'own' or p_page->'step'->>'operationId' is distinct from r.operation_id::text
    or d->>'state' is distinct from 'succeeded' or exists(select 1 from jsonb_array_elements(p_page->'candidates') c
      where (c->'canonical'->>'postId') is null or not ((c->'canonical'->>'postId')=any(r.selection))) then raise exception 'home_invalid_local_recovery'; end if;
  update public.home_local_receipts set completed_at=clock_timestamp(),result=p_page where id=receipt.id;
  update public.home_source_steps set step=p_page->'step',checkpoint=p_page,revision=revision+1 where id=r.id returning * into r;
  return private.home_source_lease(s,a,r);
end $$;

do $$
declare t text; f record;
begin
  foreach t in array array['home_scopes','home_attempts','home_source_steps','home_local_receipts','home_source_reservations',
    'home_own_recovery_intents','home_targets','home_draft_refs','home_preparation_slots'] loop
    execute format('alter table public.%I owner to postgres',t);
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on table public.%I from public,anon,authenticated,service_role',t);
    execute format('grant select,insert,update on table public.%I to service_role',t);
  end loop;
  for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where (n.nspname='public' and (starts_with(p.proname::text,'home_') or p.proname in ('x_analytics_loaded_metrics','x_analytics_initial_evidence')))
      or (n.nspname='private' and starts_with(p.proname::text,'home_')) loop
    execute format('alter function %s owner to postgres',f.signature);
    execute format('revoke all on function %s from public,anon,authenticated',f.signature);
    execute format('grant execute on function %s to service_role',f.signature);
  end loop;
end $$;
commit;
