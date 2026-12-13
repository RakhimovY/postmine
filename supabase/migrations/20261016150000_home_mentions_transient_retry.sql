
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
    if ((r.source='niche' and r.step->'dispatch'->>'state'='not_dispatched')
        or (r.source='mentions' and r.step->'dispatch'->>'state'='dispatched_failed'
          and r.step->'dispatch'->>'failureRetryEvidenceId' is not null))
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
      and ((r.step->'dispatch'->>'state'='not_dispatched')
        or (r.source='mentions' and r.step->'dispatch'->>'state'='dispatched_failed'
          and r.step->'dispatch'->>'failureRetryEvidenceId' is not null))
      and not exists(select 1 from public.x_api_usage u where u.scope_id=r.operation_id::text)
    then
      update public.home_source_steps set generation=a.generation,lease_token=gen_random_uuid(),
        step=step||jsonb_build_object('leaseExpiresAt',a.expires_at,'status','pending','retryable',false,'pauseReason',null)
        where id=r.id returning * into r;
      if r.source='mentions' then
        update public.home_local_receipts set request_id=req,completed_at=null,result=null
          where operation_id=r.operation_id and scope_id=s.id and domain='source_read' returning id into receipt;
        if receipt is null then raise exception 'home_invalid_receipt'; end if;
        update public.home_source_steps set step=step||jsonb_build_object('dispatch',jsonb_build_object(
          'state','unknown','outcome','running','requestId',req,'admissionReceiptId',receipt::text))
          where id=r.id returning * into r;
      end if;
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
