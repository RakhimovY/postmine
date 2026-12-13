begin;

alter table public.home_source_steps drop constraint home_source_steps_source_check,
  add constraint home_source_steps_source_check check(source in ('own','mentions','niche','lead'));
alter table public.home_targets drop constraint home_targets_source_check,
  add constraint home_targets_source_check check(source in ('mentions','niche','own','lead'));

create or replace function public.home_claim_source(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_source text,p_discovery jsonb,p_retry boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; op uuid:=gen_random_uuid(); req uuid:=gen_random_uuid(); receipt uuid; w jsonb; origin uuid;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  if p_source not in ('own','mentions','niche','lead') or (p_source in ('niche','lead') and (p_discovery->>'purpose' is distinct from 'home')) then raise exception 'home_invalid_source'; end if;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source=p_source for update;
  if found then
    w:=private.home_niche_retry_work(a,r); origin:=private.home_niche_failure(s,r);
    if p_retry and r.generation<>a.generation and origin is not null and w->>'originReceiptId'=origin::text
      and (w->>'revision')::integer=r.revision and (w->>'retryOrdinal')::integer=r.niche_retry_count+1
      and r.niche_retry_count<2 and r.niche_failure_receipt_id=origin and private.home_niche_retry_due(r.niche_failure_retry_at,clock_timestamp())
      and a.ends_at>clock_timestamp() and (clock_timestamp() at time zone a.time_zone)::date=a.local_day
    then
      r.step:=r.step||jsonb_build_object('dispatch',jsonb_build_object('state','not_dispatched'),'leaseExpiresAt',a.expires_at,
        'status','pending','retryable',false,'pauseReason',null,'cursor',null,'hasMore',false,'providerEnd',false,'contentRevision',null);
      update public.home_source_steps set generation=a.generation,lease_token=gen_random_uuid(),step=r.step,
        checkpoint=case when checkpoint is null then null else jsonb_set(checkpoint,'{step}',r.step) end,
        admission_selection=null where id=r.id returning * into r;
      return private.home_source_lease(s,a,r,true);
    end if;
    if p_retry and r.generation<>a.generation and exists(select 1 from jsonb_array_elements(a.admitted_work) item
      where item->>'stepId'=r.id::text and item->>'operationId'=r.operation_id::text and (item->>'revision')::integer=r.revision)
      and ((r.step->'dispatch'->>'state'='not_dispatched') or (r.source='mentions' and r.step->'dispatch'->>'state'='dispatched_failed'
        and r.step->'dispatch'->>'failureRetryEvidenceId' is not null))
      and not exists(select 1 from public.x_api_usage u where u.scope_id=r.operation_id::text)
    then
      update public.home_source_steps set generation=a.generation,lease_token=gen_random_uuid(),
        step=step||jsonb_build_object('leaseExpiresAt',a.expires_at,'status','pending','retryable',false,'pauseReason',null) where id=r.id returning * into r;
      if r.source='mentions' then
        update public.home_local_receipts set request_id=req,completed_at=null,result=null
          where operation_id=r.operation_id and scope_id=s.id and domain='source_read' returning id into receipt;
        if receipt is null then raise exception 'home_invalid_receipt'; end if;
        update public.home_source_steps set step=step||jsonb_build_object('dispatch',jsonb_build_object(
          'state','unknown','outcome','running','requestId',req,'admissionReceiptId',receipt::text)) where id=r.id returning * into r;
      end if;
      return private.home_source_lease(s,a,r,true);
    end if;
    return private.home_source_lease(s,a,r);
  end if;
  if p_retry or a.generation<>0 then raise exception 'home_retry_work_only'; end if;
  insert into public.home_source_steps(id,scope_id,attempt_id,source,operation_id,generation,discovery,step)
  values(p_step,s.id,a.id,p_source,op,a.generation,p_discovery,jsonb_build_object('source',p_source,'stepId',p_step,'operationId',op,
    'leaseExpiresAt',a.expires_at,'dispatch',jsonb_build_object('state','not_dispatched'),'status','pending','retryable',false,'pauseReason',null,
    'cursor',null,'hasMore',false,'invocationSettled',false,'providerEnd',false,'contentRevision',null,'dataRevision',null)) returning * into r;
  if p_source in ('own','mentions') then
    insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,source_step_id) values(s.id,op,req,'source_read',r.id) returning id into receipt;
    update public.home_source_steps set step=step||jsonb_build_object('dispatch',jsonb_build_object(
      'state','unknown','outcome','running','requestId',req,'admissionReceiptId',receipt::text)) where id=r.id returning * into r;
  end if;
  return private.home_source_lease(s,a,r,true);
end $$;

create or replace function public.home_reserve_feeds_search(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
  p_step uuid,p_operation uuid,p_revision integer,p_lease uuid,p_page_index integer,p_op text,p_day text,
  p_estimated_credits integer,p_estimate_basis text,p_basis_ref text,p_cap numeric)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; usage uuid; previous public.home_source_reservations;
  v_day text:=private.x_api_usage_day(); admission jsonb; w jsonb; ordinal integer; origin uuid;
begin
  if p_op is distinct from 'advanced_search' or p_page_index is null or p_page_index not between 0 and 2
    or p_estimated_credits is distinct from 300 or p_estimate_basis is distinct from 'pilot_observed'
    or p_basis_ref is null or btrim(p_basis_ref)='' or (p_cap is not null and (p_cap<=0 or p_cap<>trunc(p_cap) or p_cap in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)))
    or p_basis_ref is distinct from 'feeds full-page reservation: 15 credits/row x 20 rows (INTEGRATION.md:7)' then raise exception 'home_invalid_reservation'; end if;
  perform pg_advisory_xact_lock(hashtextextended('x_api_usage:scope:'||p_operation::text,0));
  perform pg_advisory_xact_lock(hashtextextended('x_api_usage:day:'||v_day,0));
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  select * into r from public.home_source_steps where id=p_step and scope_id=s.id and attempt_id=a.id and source in ('niche','lead') for update;
  if not found or s.current_attempt_id is distinct from a.id or r.operation_id is distinct from p_operation then return jsonb_build_object('kind','stale'); end if;
  if a.generation is distinct from p_generation or a.invocation_token is distinct from p_token or a.expires_at<=clock_timestamp()
    or a.invocation_state not in ('scheduled','running') or r.generation<>a.generation or r.lease_token is distinct from p_lease
    or r.revision is distinct from p_revision or r.step->>'leaseExpiresAt' is null or (r.step->>'leaseExpiresAt')::timestamptz<=clock_timestamp()
    then return jsonb_build_object('kind','stale'); end if;
  w:=private.home_niche_retry_work(a,r); ordinal:=coalesce((w->>'retryOrdinal')::integer,0);
  if ordinal<r.niche_retry_count or ordinal>r.niche_retry_count+1 then return jsonb_build_object('kind','stale'); end if;
  if exists(select 1 from public.home_source_reservations where operation_id=r.operation_id and retry_ordinal=ordinal and page_index=p_page_index)
    then return jsonb_build_object('kind','joined'); end if;
  if r.checkpoint is null or (r.step->>'invocationSettled')::boolean then return jsonb_build_object('kind','stale'); end if;
  if p_page_index=0 then
    if r.step->'dispatch'->>'state'<>'not_dispatched' then return jsonb_build_object('kind','joined'); end if;
    if ordinal>0 then
      origin:=private.home_niche_failure(s,r);
      if origin is null or ordinal<>r.niche_retry_count+1 or w->>'originReceiptId' is distinct from origin::text
        or r.niche_retry_count>=2 or r.niche_failure_receipt_id is distinct from origin or not private.home_niche_retry_due(r.niche_failure_retry_at,clock_timestamp())
        or a.ends_at<=clock_timestamp() or (clock_timestamp() at time zone a.time_zone)::date<>a.local_day
        then return jsonb_build_object('kind','stale'); end if;
    elsif exists(select 1 from public.x_api_usage where scope_id=r.operation_id::text)
      or exists(select 1 from public.home_source_reservations where operation_id=r.operation_id)
      then return jsonb_build_object('kind','joined'); end if;
  else
    if ordinal<>r.niche_retry_count or not private.home_niche_accounted(s,r) then return jsonb_build_object('kind','stale'); end if;
    select * into previous from public.home_source_reservations where operation_id=r.operation_id and scope_id=s.id and retry_ordinal=ordinal and page_index=p_page_index-1;
    if not found or r.step->'dispatch'->>'state'<>'succeeded' or r.step->'dispatch'->>'admissionReceiptId'<>previous.usage_id::text
      or not exists(select 1 from public.x_api_usage where id=previous.usage_id and outcome='ok') then return jsonb_build_object('kind','stale'); end if;
  end if;
  if a.generation>0 and not exists(select 1 from jsonb_array_elements(a.admitted_work) item
    where item->>'stepId'=r.id::text and item->>'operationId'=r.operation_id::text) then return jsonb_build_object('kind','stale'); end if;
  admission:=public.x_api_reserve_usage('twitterapi',p_op,'home_niche',s.workspace_id,s.user_id,s.x_account_id,r.operation_id::text,
    p_page_index+1,p_estimated_credits,p_estimate_basis,p_basis_ref,p_cap,null,null);
  if admission->>'kind'='pause' then return admission; end if;
  usage:=(admission->>'id')::uuid;
  insert into public.home_source_reservations(operation_id,scope_id,retry_ordinal,page_index,usage_id,acknowledged_revision)
    values(r.operation_id,s.id,ordinal,p_page_index,usage,r.revision);
  if ordinal>r.niche_retry_count then update public.home_source_steps set niche_retry_count=ordinal where id=r.id; end if;
  if ordinal>0 then return jsonb_build_object('kind','retry_reserved','id',usage,'retryOrdinal',ordinal); end if;
  return jsonb_build_object('kind','reserved','id',usage);
end $$;

create or replace function public.home_claim_preparation_storage(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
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
  if a.generation<>0 and not coalesce(private.home_niche_funded_retry(s,a,r),false) then raise exception 'home_retry_work_only'; end if;
  if (r.step->>'invocationSettled')::boolean is distinct from true or r.step->'dispatch'->>'state' is distinct from 'succeeded'
    or not exists(select 1 from jsonb_array_elements(r.checkpoint->'candidates') c where c=p_candidate) then raise exception 'home_source_not_settled'; end if;
  if exists(select 1 from public.home_targets where scope_id=s.id and post_id=post) then raise exception 'home_target_fenced'; end if;
  if r.source='own' and (r.selection is null or not (post=any(r.selection))) then raise exception 'home_invalid_selection'; end if;
  if r.source in ('niche','lead') and p_candidate->'canonical'->'author'->>'id'=s.x_account_id then raise exception 'home_own_author'; end if;
  if (select count(*) from public.home_targets where scope_id=s.id and ((source='lead')=(r.source='lead'))
      and (attempt_id=a.id or (handled_at is null and position is not null)))>=(case when r.source='lead' then 2 else 10 end)
    or (r.source='own' and (select count(*) from public.home_targets where scope_id=s.id and kind='own'
      and (attempt_id=a.id or (handled_at is null and position is not null)))>=2) then raise exception 'home_capacity'; end if;
  maximum:=case r.source when 'own' then 2 when 'lead' then 2 else 4 end;
  if r.source='niche' then maximum:=maximum+coalesce((select greatest(0,4-jsonb_array_length(checkpoint->'candidates')) from public.home_source_steps
    where scope_id=s.id and attempt_id=a.id and source='mentions' and (step->>'invocationSettled')::boolean limit 1),0); end if;
  if r.admission_selection is null then
    available:=least(maximum,(case when r.source='lead' then 2 else 10 end)-(select count(*) from public.home_targets where scope_id=s.id
      and ((source='lead')=(r.source='lead')) and (attempt_id=a.id or (handled_at is null and position is not null))));
    if r.source='own' then available:=least(available,2-(select count(*) from public.home_targets where scope_id=s.id and kind='own'
      and (attempt_id=a.id or (handled_at is null and position is not null)))); end if;
    select coalesce(array_agg(id order by ord),'{}') into r.admission_selection from (
      select case when r.source='own' then c->'canonical'->>'postId' else c->'canonical'->>'id' end as id,ord
      from jsonb_array_elements(r.checkpoint->'candidates') with ordinality v(c,ord)
      where not exists(select 1 from public.home_targets prior where prior.scope_id=s.id and (prior.target_key=c->>'targetKey'
          or prior.post_id=(case when r.source='own' then c->'canonical'->>'postId' else c->'canonical'->>'id' end)))
        and (r.source<>'lead' or not exists(select 1 from public.home_source_steps o where o.scope_id=s.id and o.attempt_id=a.id
          and o.source in ('own','niche','mentions') and (case when r.source='own' then c->'canonical'->>'postId' else c->'canonical'->>'id' end)=any(o.admission_selection)))
      order by ord limit greatest(0,available)) selected;
    update public.home_source_steps set admission_selection=r.admission_selection where id=r.id;
  end if;
  if not (post=any(r.admission_selection)) then raise exception 'home_no_refill'; end if;
  if (select count(*) from public.home_targets where attempt_id=a.id and source=r.source)
    >=(case when r.source='own' then maximum else cardinality(r.admission_selection) end) then raise exception 'home_no_refill'; end if;
  if jsonb_typeof(p_slot_inputs)<>'array' or jsonb_array_length(p_slot_inputs)<>(case when r.source='own' then 3 else 1 end) then raise exception 'home_invalid_slots'; end if;
  ordinal:=(select count(*) from public.home_targets where attempt_id=a.id);
  insert into public.home_targets(scope_id,target_key,post_id,kind,source,attempt_id,reservation_ordinal,candidate)
    values(s.id,p_candidate->>'targetKey',post,p_candidate->>'kind',r.source,a.id,ordinal,p_candidate) returning * into t;
  insert into public.home_local_receipts(scope_id,operation_id,request_id,domain,completed_at)
    values(s.id,t.preparation_operation_id,gen_random_uuid(),'preparation_storage',clock_timestamp()) returning id into receipt;
  for item in select value from jsonb_array_elements(p_slot_inputs) loop
    insert into public.home_draft_refs(scope_id,card_id,variant,composer_project_id) values(s.id,t.id,(item->>'slot')::integer,a.composer_project_id);
    insert into public.home_preparation_slots(scope_id,card_id,slot,generation,local_receipt_id,original_inputs,payload_fingerprint)
      values(s.id,t.id,(item->>'slot')::integer,a.generation,receipt,item->'inputs',item->>'payloadFingerprint');
  end loop;
  return jsonb_build_object('disposition','claimed','card',to_jsonb(t),'receiptDomain','preparation_storage','localReceiptId',receipt,
    'slots',(select jsonb_agg(to_jsonb(v) order by slot) from public.home_preparation_slots v where card_id=t.id));
end $$;

create or replace function public.home_complete_day_selection(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; src text; need integer;
  taken text[]; picked jsonb; picked_ids text[]; appended jsonb:='[]'::jsonb;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  if a.selection_completed_at is not null then return jsonb_build_object('disposition','already','appended','[]'::jsonb); end if;
  need:=10-(select count(*) from public.home_targets where scope_id=s.id and attempt_id=a.id and source<>'lead');
  select coalesce(array_agg(x),'{}'::text[]) into taken from (select unnest(admission_selection) x from public.home_source_steps
    where scope_id=s.id and attempt_id=a.id and source in ('niche','mentions') and admission_selection is not null) q;
  foreach src in array array['niche','mentions'] loop
    exit when need<=0;
    select * into r from public.home_source_steps where scope_id=s.id and attempt_id=a.id and source=src for update;
    if not found or r.generation<>a.generation or r.checkpoint is null
      or (r.step->>'invocationSettled')::boolean is distinct from true or r.step->'dispatch'->>'state' is distinct from 'succeeded' then continue; end if;
    select coalesce(jsonb_agg(v.key order by v.ord),'[]'::jsonb),coalesce(array_agg(v.pid order by v.ord),'{}'::text[])
      into picked,picked_ids from (
      select c->>'targetKey' as key,c->'canonical'->>'id' as pid,x.ord
      from jsonb_array_elements(r.checkpoint->'candidates') with ordinality x(c,ord)
      where c->'canonical'->>'id' ~ '^[1-9][0-9]*$'
        and not (c->'canonical'->>'id'=any(taken))
        and not exists(select 1 from public.home_targets prior where prior.scope_id=s.id
          and (prior.target_key=c->>'targetKey' or prior.post_id=c->'canonical'->>'id'))
        and (src<>'niche' or c->'canonical'->'author'->>'id' is distinct from s.x_account_id)
      order by x.ord limit need) v;
    if coalesce(cardinality(picked_ids),0)=0 then continue; end if;
    update public.home_source_steps set admission_selection=coalesce(admission_selection,'{}'::text[])||picked_ids where id=r.id;
    taken:=taken||picked_ids;
    need:=need-cardinality(picked_ids);
    appended:=appended||coalesce((select jsonb_agg(jsonb_build_object('source',src,'targetKey',k)) from jsonb_array_elements_text(picked) k),'[]'::jsonb);
  end loop;
  update public.home_attempts set selection_completed_at=clock_timestamp(),revision=revision+1 where id=a.id;
  return jsonb_build_object('disposition','completed','appended',appended);
end $$;
revoke all on function public.home_complete_day_selection(uuid,uuid,text,uuid,integer,uuid) from public,anon,authenticated;
grant execute on function public.home_complete_day_selection(uuid,uuid,text,uuid,integer,uuid) to service_role;

create or replace function private.home_expose(s public.home_scopes,a public.home_attempts,p_prior boolean) returns void
language plpgsql security definer set search_path='' as $$
declare t public.home_targets; slots jsonb; n timestamptz:=clock_timestamp(); pos bigint:=s.next_position;
  total integer; lead_total integer; own_total integer; eligible boolean;
begin
  perform 1 from public.home_attempts where scope_id=s.id order by id for update;
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  for t in select * from public.home_targets where scope_id=s.id
    and (attempt_id=a.id or (position is not null and handled_at is null)) order by position nulls last,reservation_ordinal,target_key loop
    if t.attempt_id=a.id or t.handled_at is null then perform private.home_participate(s.id,a.id,t.id); end if;
  end loop;
  for t in select * from public.home_targets where scope_id=s.id and handled_at is null and position is null
    and (p_prior or attempt_id=a.id)
    order by attempt_id,case when source='mentions' then 0 when kind='own' then 2 when source='lead' then 3 else 1 end,reservation_ordinal,target_key loop
    slots:=private.home_public_slots(s.id,t.id);
    if jsonb_array_length(slots)<>(case when t.kind='own' then 3 else 1 end)
      or (select count(*) from public.home_draft_refs where card_id=t.id and scope_id=s.id)<>(case when t.kind='own' then 3 else 1 end)
      or t.candidate->'scope'<>jsonb_build_object('userId',s.user_id,'workspaceId',s.workspace_id,'xAccountId',s.x_account_id)
      or t.candidate->>'targetKey' is distinct from t.target_key
      or t.candidate->>'source' is distinct from t.source or t.candidate->>'kind' is distinct from t.kind
      or exists(select 1 from jsonb_array_elements(slots) slot where slot->>'requestRecordId' is not null
        and not coalesce((slot->>'bindingValid')::boolean,false))
      or not exists(select 1 from public.home_source_steps source where source.scope_id=s.id
        and source.attempt_id=t.attempt_id and source.source=t.source
        and exists(select 1 from jsonb_array_elements(source.checkpoint->'candidates') candidate where candidate=t.candidate))
    then continue; end if;
    eligible:=exists(select 1 from jsonb_array_elements(slots) v where (v->>'accepted')::boolean
      or (t.kind='reply' and (v->>'bindingValid')::boolean and ((v->>'failed')::boolean or (v->>'ended')::boolean)));
    if not eligible then continue; end if;
    select count(*) filter(where card.source<>'lead'),count(*) filter(where card.source='lead'),count(*) filter(where card.kind='own')
      into total,lead_total,own_total
      from public.home_targets card where card.scope_id=s.id and (
        (card.handled_at is null and (card.position is not null or (card.attempt_id=a.id and card.capacity_active)))
        or exists(select 1 from public.home_attempt_cards member where member.attempt_id=a.id and member.card_id=card.id));
    if not exists(select 1 from public.home_attempt_cards where attempt_id=a.id and card_id=t.id)
      and ((t.source='lead' and lead_total>=2) or (t.source<>'lead' and total>=10) or (t.kind='own' and own_total>=2)) then continue; end if;
    perform private.home_participate(s.id,a.id,t.id);
    update public.home_targets set position=pos,first_shown_at=n,revision=revision+1 where id=t.id;
    pos:=pos+1;
  end loop;
  update public.home_scopes set next_position=pos where id=s.id;
end $$;

commit;
