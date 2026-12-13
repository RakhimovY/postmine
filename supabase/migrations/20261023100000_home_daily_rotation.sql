begin;

alter table public.home_attempts add column selection_completed_at timestamptz;

create or replace function public.home_admit_entry(p_user uuid,p_workspace uuid,p_x text,p_zone text,p_zone_source text,p_project uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; n timestamptz; d date;
begin
  s:=private.home_scope(p_user,p_workspace,p_x,true);
  if p_project is not null and not exists(select 1 from public.projects p join public.workspace_members m on m.workspace_id=p.workspace_id
    where p.id=p_project and p.workspace_id=p_workspace and m.user_id=p_user) then raise exception 'home_project_unavailable'; end if;
  if p_project is null and exists(select 1 from public.projects p join public.workspace_members m on m.workspace_id=p.workspace_id
    where p.workspace_id=p_workspace and m.user_id=p_user) then raise exception 'home_project_unavailable'; end if;
  if p_zone_source not in ('queue','browser_hint') or p_zone is null then raise exception 'home_invalid_zone'; end if;
  perform 1 from public.home_attempts where scope_id=s.id order by id for update;
  n:=clock_timestamp(); d:=(n at time zone p_zone)::date;
  select * into a from public.home_attempts where id=s.current_attempt_id and scope_id=s.id;
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  if a.id is not null and (n<a.ends_at or d<=s.greatest_local_day) then
    perform private.home_expose(s,a,true);
    return jsonb_build_object('disposition','joined','attemptId',a.id,'snapshot',public.home_read_public(p_user,p_workspace,p_x));
  end if;
  update public.home_targets set handled_at=n,handled_reason='expired',capacity_active=false,revision=revision+1
    where scope_id=s.id and handled_at is null;
  insert into public.home_attempts(scope_id,local_day,time_zone,zone_source,opened_at,ends_at,
    entry_scheduled_at,entry_expires_at,invocation_token,scheduled_at,expires_at,invocation_state,composer_project_id)
  values(s.id,d,p_zone,p_zone_source,n,private.home_day_end(n,p_zone),n,n+interval '330 seconds',gen_random_uuid(),n,n+interval '330 seconds','scheduled',p_project)
  returning * into a;
  update public.home_scopes set current_attempt_id=a.id,greatest_local_day=d where id=s.id;
  s.current_attempt_id:=a.id;
  perform private.home_expose(s,a,true);
  return jsonb_build_object('disposition','admitted','attemptId',a.id,'generation',a.generation,'invocationToken',a.invocation_token,
    'snapshot',public.home_read_public(p_user,p_workspace,p_x));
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
  if r.source='niche' and p_candidate->'canonical'->'author'->>'id'=s.x_account_id then raise exception 'home_own_author'; end if;
  if (select count(*) from public.home_targets where scope_id=s.id and (attempt_id=a.id or (handled_at is null and position is not null)))>=10
    or (r.source='own' and (select count(*) from public.home_targets where scope_id=s.id and kind='own'
      and (attempt_id=a.id or (handled_at is null and position is not null)))>=2) then raise exception 'home_capacity'; end if;
  maximum:=case r.source when 'own' then 2 else 4 end;
  if r.source='niche' then maximum:=maximum+coalesce((select greatest(0,4-jsonb_array_length(checkpoint->'candidates')) from public.home_source_steps
    where scope_id=s.id and attempt_id=a.id and source='mentions' and (step->>'invocationSettled')::boolean limit 1),0); end if;
  if r.admission_selection is null then
    available:=least(maximum,10-(select count(*) from public.home_targets where scope_id=s.id and (attempt_id=a.id or (handled_at is null and position is not null))));
    if r.source='own' then available:=least(available,2-(select count(*) from public.home_targets where scope_id=s.id and kind='own'
      and (attempt_id=a.id or (handled_at is null and position is not null)))); end if;
    select coalesce(array_agg(id order by ord),'{}') into r.admission_selection from (
      select case when r.source='own' then c->'canonical'->>'postId' else c->'canonical'->>'id' end as id,ord
      from jsonb_array_elements(r.checkpoint->'candidates') with ordinality v(c,ord)
      where not exists(select 1 from public.home_targets prior where prior.scope_id=s.id and prior.target_key=c->>'targetKey')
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

create function public.home_complete_day_selection(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; src text; need integer;
  taken text[]; picked jsonb; picked_ids text[]; appended jsonb:='[]'::jsonb;
begin
  s:=private.home_scope(p_user,p_workspace,p_x); a:=private.home_owned_attempt(s,p_attempt,p_generation,p_token);
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  if a.selection_completed_at is not null then return jsonb_build_object('disposition','already','appended','[]'::jsonb); end if;
  need:=10-(select count(*) from public.home_targets where scope_id=s.id and attempt_id=a.id);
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

create or replace function public.home_save_composer_entry(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,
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
    if r.bound_post_id is null and t.handled_at is null then
      result:=public.save_composer_entry(p_user_id,p_workspace_id,p_project_id,null,null,p_parts,p_photos,p_title,p_scratchpad,p_thread_options);
      update public.home_draft_refs set bound_post_id=(result->>'postId')::uuid,normalized_create_digest=digest where id=r.id;
      update public.home_targets set handled_at=clock_timestamp(),handled_reason='draft_saved',capacity_active=false,revision=revision+1
        where id=t.id;
      return result;
    end if;
  end if;
  return public.save_composer_entry(p_user_id,p_workspace_id,p_project_id,null,null,p_parts,p_photos,p_title,p_scratchpad,p_thread_options);
end $$;

drop function private.home_card_expired(timestamptz,timestamptz);

commit;
