begin;

create table public.billing_native_dispatches (
 id uuid primary key default gen_random_uuid(),
 account_id uuid not null references auth.users(id) on delete cascade,
 target_id uuid not null,
 generation integer not null check(generation>0),
 executor_token uuid not null unique,
 external_account_id text not null,
 frozen_payload jsonb not null,
 plan jsonb not null,
 state text not null check(state in ('admitted','quota_blocked','closed')),
 admission jsonb,
 created_at timestamptz not null default clock_timestamp(),
 unique(target_id,generation)
);
create table public.billing_native_parts (
 dispatch_id uuid not null references public.billing_native_dispatches(id) on delete cascade,
 step_id text not null,
 account_id uuid not null references auth.users(id) on delete cascade,
 request_id text not null unique,
 quote jsonb not null,
 plan_part jsonb not null,
 state text not null default 'reserved' check(state in ('reserved','started','confirmed','no_send')),
 started_at timestamptz,
 actual_payload jsonb,
 primary key(dispatch_id,step_id),
 check((started_at is null)=(actual_payload is null))
);
create table public.billing_native_receipts (
 id uuid primary key default gen_random_uuid(),
 account_id uuid not null references auth.users(id) on delete cascade,
 dispatch_id uuid not null,
 step_id text not null,
 target_id uuid not null,
 request_record_id uuid not null references public.ai_credit_requests(id) on delete cascade,
 remote_post_id text not null check(remote_post_id ~ '^[0-9]{1,30}$'),
 permalink text not null,
 parent_post_id text,
 payload_fingerprint text not null check(payload_fingerprint ~ '^[a-f0-9]{64}$'),
 achieved_at timestamptz not null default clock_timestamp(),
 foreign key(dispatch_id,step_id) references public.billing_native_parts(dispatch_id,step_id) on delete cascade,
 unique(dispatch_id,step_id), unique(account_id,remote_post_id)
);
create table public.billing_native_no_send (
 id uuid primary key default gen_random_uuid(),
 account_id uuid not null references auth.users(id) on delete cascade,
 dispatch_id uuid not null,
 step_id text not null,
 target_id uuid not null,
 request_record_id uuid not null references public.ai_credit_requests(id) on delete cascade,
 payload_fingerprint text not null check(payload_fingerprint ~ '^[a-f0-9]{64}$'),
 reason text not null check(reason in ('never_started','provider_rejected')),
 provider_error_code text,
 achieved_at timestamptz not null default clock_timestamp(),
 foreign key(dispatch_id,step_id) references public.billing_native_parts(dispatch_id,step_id) on delete cascade,
 unique(dispatch_id,step_id), unique(request_record_id),
 check((reason='never_started' and provider_error_code is null)
  or (reason='provider_rejected' and provider_error_code in ('x_auth','x_bad_request','x_duplicate','x_rate_limited')))
);
create table public.billing_native_schedule_transitions (
 id uuid primary key default gen_random_uuid(),
 account_id uuid not null references auth.users(id) on delete cascade,
 plan_id uuid not null,
 post_id uuid not null,
 plan_revision integer not null,
 preview_digest text not null,
 achieved_at timestamptz not null default clock_timestamp(),
 unique(plan_id,plan_revision)
);
create trigger billing_native_receipt_immutable before update or delete on public.billing_native_receipts
 for each row execute function private.billing_owned_immutable();
create trigger billing_native_no_send_immutable before update or delete on public.billing_native_no_send
 for each row execute function private.billing_owned_immutable();
create trigger billing_native_schedule_immutable before update or delete on public.billing_native_schedule_transitions
 for each row execute function private.billing_owned_immutable();

create function private.billing_native_schedule_source() returns trigger
language plpgsql security definer set search_path='' as $$
declare owner_id uuid;
begin
 if new.lifecycle<>'scheduled' then return new; end if;
 if tg_op='UPDATE' then
  if old.lifecycle='scheduled' and old.payload=new.payload and old.instant_utc=new.instant_utc
   and old.preview_digest=new.preview_digest then return new; end if;
 end if;
 select w.owner_id into owner_id from public.workspaces w where w.id=new.workspace_id;
 if owner_id is distinct from new.user_id then raise exception 'native_owner_mismatch'; end if;
 insert into public.billing_native_schedule_transitions(account_id,plan_id,post_id,plan_revision,preview_digest)
 values(owner_id,new.id,new.post_id,new.plan_revision,new.preview_digest) on conflict do nothing;
 return new;
end $$;
create trigger billing_native_schedule_source after insert or update on public.post_schedule_plans
 for each row execute function private.billing_native_schedule_source();

create function private.billing_native_lock_target(p_target uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare owner_id uuid; post_id uuid;
begin
 select w.owner_id,p.id into owner_id,post_id from public.post_targets t
 join public.posts p on p.id=t.post_id join public.workspaces w on w.id=p.workspace_id where t.id=p_target;
 if owner_id is null then raise exception 'native_target_not_found'; end if;
 perform private.billing_lock_owner(owner_id);
 perform private.billing_permanent(owner_id);
 perform 1 from public.posts where id=post_id for update;
 perform 1 from public.post_targets where id=p_target for update;
 return owner_id;
end $$;

create function private.billing_native_classify(p_target uuid,p_step text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.post_targets; p public.posts; a public.social_accounts;
 owner_id uuid; parent_id text; binding jsonb; parent_owner text; origin_ref text; own boolean;
begin
 select * into strict t from public.post_targets where id=p_target;
 select * into strict p from public.posts where id=t.post_id;
 select w.owner_id into owner_id from public.workspaces w where w.id=p.workspace_id;
 select * into strict a from public.social_accounts where id=t.account_id;
 if a.workspace_id<>p.workspace_id or a.platform<>'x' or a.disconnected_at is not null
  or a.status='expired' or btrim(coalesce(a.meta->>'xUserId',''))='' then raise exception 'native_account_unavailable'; end if;
 select c.input_state->'replySource' into binding from public.composer_conversations c
 where c.id=p.conversation_id and c.user_id=owner_id and c.workspace_id=p.workspace_id and c.project_id=p.project_id;
 if coalesce(t.payload->'publicationIntent'->>'kind','') not in ('standalone','reply')
  and (t.payload ? 'publicationIntent' or (binding is not null and binding<>'null'::jsonb))
  then raise exception 'native_class_ambiguous'; end if;
 parent_id:=nullif(t.payload->'publicationIntent'->>'targetPostId','');
 if binding is not null and binding<>'null'::jsonb and
  (t.payload->'publicationIntent'->>'kind' is distinct from 'reply'
   or binding->>'targetPostId' is distinct from parent_id or binding->>'xAccountId' is distinct from a.meta->>'xUserId') then
  raise exception 'native_class_ambiguous';
 end if;
 if t.payload->'publicationIntent'->>'kind'='reply' then
  if parent_id is null or binding is null or binding='null'::jsonb then raise exception 'native_class_ambiguous'; end if;
  own:=exists(select 1 from public.x_own_posts x where x.workspace_id=p.workspace_id
    and x.x_user_id=a.meta->>'xUserId' and x.post_id=parent_id)
   or exists(select 1 from public.post_targets pt join public.posts pp on pp.id=pt.post_id
     join public.social_accounts sa on sa.id=pt.account_id where pp.workspace_id=p.workspace_id
      and sa.meta->>'xUserId'=a.meta->>'xUserId' and pt.status='published'
      and (pt.remote_post_id=parent_id or exists(select 1 from jsonb_array_elements(coalesce(pt.segment_state,'[]')) s where s->>'remotePostId'=parent_id)));
  if own then
   if binding->>'targetKind' is distinct from 'own_post' then raise exception 'native_class_ambiguous'; end if;
   parent_owner:=a.meta->>'xUserId';
  else
   if coalesce(binding->>'targetKind','inbox')<>'inbox' then raise exception 'native_class_ambiguous'; end if;
   select rp.author_id,ri.id::text into parent_owner,origin_ref
    from public.replies_inbox_items ri join public.replies_posts rp
     on rp.workspace_id=ri.workspace_id and rp.user_id=ri.user_id and rp.x_account_id=ri.x_account_id and rp.x_post_id=ri.x_post_id
    where ri.workspace_id=p.workspace_id and ri.user_id=owner_id and ri.x_account_id=a.meta->>'xUserId'
     and ri.x_post_id=parent_id and rp.availability='available'
     and rp.author_id is not null and rp.author_id<>a.meta->>'xUserId'
     and (rp.mention_user_ids ? (a.meta->>'xUserId') or exists(
      select 1 from jsonb_array_elements(rp.referenced_posts) ref join public.replies_posts quoted
       on quoted.workspace_id=rp.workspace_id and quoted.user_id=rp.user_id and quoted.x_account_id=rp.x_account_id
        and quoted.x_post_id=ref->>'id'
      where ref->>'type'='quoted' and quoted.author_id=a.meta->>'xUserId'));
   if parent_owner is null or origin_ref is null then raise exception 'native_class_ambiguous'; end if;
  end if;
 end if;
 if p_step not in ('main:0','segment:0') then
  select 'native-step:'||p_target||':'||(part->'payload'->'parent'->>'stepId') into parent_id
   from public.billing_native_dispatches d cross join lateral jsonb_array_elements(d.plan->'parts') part
   where d.target_id=p_target and part->>'stepId'=p_step order by d.generation desc limit 1;
  if parent_id is null then raise exception 'native_class_ambiguous'; end if;
  parent_owner:=a.meta->>'xUserId'; origin_ref:=null;
 end if;
 return jsonb_build_object('class',case when origin_ref is not null and p_step in ('main:0','segment:0') then 'foreign_direct_reply' else 'own_publication' end,
  'parentId',parent_id,'parentOwnerRef',parent_owner,'replyOriginRef',origin_ref,
  'groupRef',p.id::text,'routeRef','native-x:'||t.id);
end $$;

create function public.billing_native_admit(p_target uuid,p_executor uuid,p_payload jsonb,p_plan jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare owner_id uuid; t public.post_targets; d public.billing_native_dispatches; part jsonb; binding jsonb;
 quote jsonb; parts jsonb:='[]'; request_id text; evidence_ref text; v_admission jsonb; gen integer; external_id text;
 begin
 owner_id:=private.billing_native_lock_target(p_target);
 select * into strict t from public.post_targets where id=p_target;
 if t.platform<>'x' or t.payload is distinct from p_payload or jsonb_typeof(p_plan->'parts')<>'array'
  or jsonb_array_length(p_plan->'parts')=0 then raise exception 'native_payload_changed'; end if;
 select * into d from public.billing_native_dispatches where target_id=p_target order by generation desc limit 1 for update;
 if found then
  if d.frozen_payload is distinct from p_payload or d.plan is distinct from p_plan then raise exception 'native_payload_changed'; end if;
  if d.state<>'closed' then
   return jsonb_build_object('dispatchId',d.id,'generation',d.generation,'state',d.state,'claimed',false,'admission',d.admission);
  end if;
  if exists(select 1 from public.billing_native_parts np where np.dispatch_id=d.id and np.state in ('reserved','started')) then
   raise exception 'native_outcome_unknown'; end if;
  if not exists(select 1 from public.billing_native_parts np where np.dispatch_id=d.id and np.state='no_send')
   and d.admission is not null then
   return jsonb_build_object('dispatchId',d.id,'generation',d.generation,'state','closed','claimed',false,'admission',d.admission);
  end if;
 end if;
 if t.status not in ('queued','publishing') or t.dispatch_state is not null or t.error_code='publish_outcome_unknown'
  or not exists(select 1 from public.posts p where p.id=t.post_id and p.status='publishing')
  then raise exception 'native_outcome_unknown'; end if;
 select a.meta->>'xUserId' into external_id from public.social_accounts a
 join public.posts p on p.id=t.post_id and p.workspace_id=a.workspace_id
 where a.id=t.account_id and a.platform='x' and a.disconnected_at is null
  and a.status<>'expired' and btrim(coalesce(a.meta->>'xUserId',''))<>'';
 if external_id is null then raise exception 'native_account_unavailable'; end if;
 update public.post_targets set status='publishing' where id=p_target and status='queued';
 gen:=coalesce(d.generation,0)+1;
 insert into public.billing_native_dispatches(account_id,target_id,generation,executor_token,external_account_id,frozen_payload,plan,state)
 values(owner_id,p_target,gen,p_executor,external_id,p_payload,p_plan,'admitted') returning * into d;
 for part in select value from jsonb_array_elements(p_plan->'parts') loop
  if part->>'stepId' is distinct from (part->>'kind')||':'||(part->>'index')
   or part->>'payloadFingerprint' !~ '^[a-f0-9]{64}$' or jsonb_typeof(part->'hasLinks')<>'boolean'
   or part->>'kind' not in ('main','segment','first_comment') then raise exception 'native_payload_changed'; end if;
  binding:=private.billing_native_classify(p_target,part->>'stepId');
  if exists(select 1 from jsonb_array_elements(coalesce(t.segment_state,'[]')) completed
   where completed->>'kind'=part->>'kind' and completed->>'index'=part->>'index') then continue; end if;
  binding:=binding||jsonb_build_object('finalPayloadRef',part->>'payloadFingerprint');
  request_id:='native:'||d.id||':'||(part->>'stepId');
  quote:=jsonb_build_object('actionId',case when binding->>'class'='foreign_direct_reply' then 'native_direct_reply' else 'native_publication' end,
   'resource',case when binding->>'class'='foreign_direct_reply' then 'api_reply' else 'publishing' end,
   'costUnits',case when binding->>'class'='foreign_direct_reply' or not (part->>'hasLinks')::boolean then '1000000' else '15000000' end,
   'policyVersion','billing-v2-'||(private.billing_effective_entitlement(owner_id,clock_timestamp())->>'tier'),
   'payloadFingerprint',part->>'payloadFingerprint','native',binding);
  insert into public.billing_native_parts(dispatch_id,step_id,account_id,request_id,quote,plan_part)
   values(d.id,part->>'stepId',owner_id,request_id,quote,part);
  parts:=parts||jsonb_build_array(jsonb_build_object('stepId',part->>'stepId','requestId',request_id,'quote',quote));
 end loop;
 if jsonb_array_length(parts)=0 then
  update public.billing_native_dispatches set state='closed' where id=d.id;
  return jsonb_build_object('dispatchId',d.id,'generation',gen,'state','closed','claimed',true);
 end if;
 evidence_ref:='native-dispatch:'||d.id;
 begin
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts)
   values(evidence_ref,owner_id,'native_dispatch',jsonb_build_object('dispatchRequestId','native:'||d.id,'parts',parts,
    'targetId',p_target,'generation',gen,'producer','billing_native_admit'));
  v_admission:=public.billing_reserve_dispatch(owner_id,jsonb_build_object('dispatchRequestId','native:'||d.id,
   'parts',parts,'dispatchEvidenceRef',evidence_ref,'leaseExpiresAt',clock_timestamp()+interval '10 minutes'));
 exception when others then
  if sqlerrm<>'insufficient_balance' then raise; end if;
  update public.billing_native_dispatches set state='quota_blocked' where id=d.id;
  delete from public.billing_native_parts where dispatch_id=d.id;
  update public.post_targets set status='failed',error_code='native_quota_exhausted',error_message=null,dispatch_state=null where id=p_target;
  update public.posts set status='blocked' where id=t.post_id;
  return jsonb_build_object('dispatchId',d.id,'generation',gen,'state','quota_blocked','claimed',true);
 end;
 update public.billing_native_dispatches set admission=v_admission where id=d.id;
 return jsonb_build_object('dispatchId',d.id,'generation',gen,'state','admitted','claimed',true,'admission',v_admission);
end $$;

create function private.billing_native_check_payload(p_dispatch uuid,p_executor uuid,p_step text,p_part jsonb,p_actual jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part public.billing_native_parts; t public.post_targets;
 owner_id uuid; body jsonb; parent_id text; first_url text; expected_text text; media_count integer;
begin
 select * into strict d from public.billing_native_dispatches where id=p_dispatch;
 owner_id:=private.billing_native_lock_target(d.target_id);
 select * into strict d from public.billing_native_dispatches where id=p_dispatch for update;
 select * into strict part from public.billing_native_parts where dispatch_id=d.id and step_id=p_step for update;
 select * into strict t from public.post_targets where id=d.target_id;
 if d.account_id<>owner_id or d.executor_token<>p_executor or d.state<>'admitted'
  or part.state<>'reserved' or part.started_at is not null or part.plan_part is distinct from p_part
  or t.payload is distinct from d.frozen_payload or t.status<>'publishing' or t.dispatch_state is not null
  or not exists(select 1 from public.social_accounts a where a.id=t.account_id
   and a.meta->>'xUserId'=d.external_account_id and a.disconnected_at is null and a.status<>'expired') then
  raise exception 'native_start_refused';
 end if;
 body:=part.plan_part->'payload';
 if body->'parent'->>'kind'='step' then
  select r.remote_post_id into parent_id from public.billing_native_receipts r
   join public.billing_native_dispatches prior on prior.id=r.dispatch_id
   where prior.target_id=d.target_id and prior.external_account_id=d.external_account_id
    and r.step_id=body->'parent'->>'stepId' and r.account_id=owner_id
   order by prior.generation desc limit 1;
  if parent_id is null then
   select step->>'remotePostId' into parent_id from jsonb_array_elements(coalesce(t.segment_state,'[]')) step
    where (step->>'kind')||':'||(step->>'index')=body->'parent'->>'stepId'
     and ((step->>'remotePostId') like 'fake-%' or ((step->>'remotePostId') ~ '^[0-9]{1,30}$' and not exists(
      select 1 from public.billing_native_parts previous join public.billing_native_dispatches prior on prior.id=previous.dispatch_id
       where prior.target_id=d.target_id and previous.step_id=body->'parent'->>'stepId')));
  end if;
  if parent_id is null then raise exception 'native_parent_unconfirmed'; end if;
 else parent_id:=nullif(d.frozen_payload->'publicationIntent'->>'targetPostId','');
 end if;
 expected_text:=body->>'text';
 if (body->>'finisher')::boolean then
  select r.permalink into first_url from public.billing_native_receipts r
   join public.billing_native_dispatches prior on prior.id=r.dispatch_id
   where prior.target_id=d.target_id and prior.external_account_id=d.external_account_id
    and r.step_id='segment:0' and r.account_id=owner_id order by prior.generation desc limit 1;
  if first_url is null then
   select step->>'permalink' into first_url from jsonb_array_elements(coalesce(t.segment_state,'[]')) step
    where step->>'kind'='segment' and step->>'index'='0'
     and ((step->>'remotePostId') like 'fake-%' or ((step->>'remotePostId') ~ '^[0-9]{1,30}$' and not exists(
      select 1 from public.billing_native_parts previous join public.billing_native_dispatches prior on prior.id=previous.dispatch_id
       where prior.target_id=d.target_id and previous.step_id='segment:0')));
  end if;
  if first_url is not null then expected_text:=expected_text||E'\n'||first_url; end if;
 end if;
 media_count:=jsonb_array_length(coalesce(body->'media','[]'))+jsonb_array_length(coalesce(body->'legacyMedia','[]'))
  +case when body->'gif'<>'null'::jsonb then 1 else 0 end
  +coalesce(jsonb_array_length(body->'privateMedia'->'images'),0);
 if p_actual->>'text' is distinct from expected_text or p_actual->>'reply_to' is distinct from parent_id
  or coalesce(p_actual->'poll','null') is distinct from coalesce(body->'poll','null')
  or coalesce((p_actual->>'paid_partnership')::boolean,false) is distinct from (body->>'paid_partnership')::boolean
  or coalesce((p_actual->>'made_with_ai')::boolean,false) is distinct from (body->>'made_with_ai')::boolean
  or jsonb_array_length(coalesce(p_actual->'media_ids','[]'))<>media_count
  or exists(select 1 from jsonb_object_keys(p_actual) key where key not in ('text','reply_to','media_ids','poll','paid_partnership','made_with_ai')) then
  raise exception 'native_payload_changed';
 end if;
end $$;

create function public.billing_native_check(p_dispatch uuid,p_executor uuid,p_step text,p_part jsonb,p_actual jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare target uuid;
begin
 perform private.billing_native_check_payload(p_dispatch,p_executor,p_step,p_part,p_actual);
 select target_id into strict target from public.billing_native_dispatches where id=p_dispatch;
 update public.post_targets set dispatch_state=jsonb_build_object('kind',p_part->>'kind','index',(p_part->>'index')::integer)
  where id=target;
end $$;

create function public.billing_native_start(p_dispatch uuid,p_executor uuid,p_step text,p_part jsonb,p_actual jsonb) returns void
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part public.billing_native_parts; t public.post_targets;
begin
 perform private.billing_native_check_payload(p_dispatch,p_executor,p_step,p_part,p_actual);
 select * into strict d from public.billing_native_dispatches where id=p_dispatch;
 select * into strict part from public.billing_native_parts where dispatch_id=d.id and step_id=p_step;
 select * into strict t from public.post_targets where id=d.target_id;
 if (p_actual->>'reply_to' is not null and p_actual->>'reply_to' !~ '^[0-9]{1,30}$')
  or ((part.plan_part->'payload'->>'finisher')::boolean and not exists(
   select 1 from jsonb_array_elements(coalesce(t.segment_state,'[]')) step
    where step->>'kind'='segment' and step->>'index'='0'
     and step->>'remotePostId' ~ '^[0-9]{1,30}$' and nullif(step->>'permalink','') is not null))
  then raise exception 'native_parent_unconfirmed'; end if;
 update public.post_targets set dispatch_state=jsonb_build_object('kind',p_part->>'kind','index',(p_part->>'index')::integer)
  where id=d.target_id;
 update public.billing_native_parts set state='started',started_at=clock_timestamp(),actual_payload=p_actual
  where dispatch_id=d.id and step_id=p_step;
 update public.ai_credit_requests set status='unknown'
  where account_id=d.account_id and request_id=part.request_id and status='reserved';
 if not found then raise exception 'native_request_not_reserved'; end if;
end $$;

create function public.billing_native_confirm(p_dispatch uuid,p_executor uuid,p_step_id text,p_remote_id text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part public.billing_native_parts; t public.post_targets;
 r public.ai_credit_requests; receipt public.billing_native_receipts; owner_id uuid;
 evidence_ref text; step jsonb; url text; result_fingerprint text;
begin
 select * into strict d from public.billing_native_dispatches where id=p_dispatch;
 owner_id:=private.billing_native_lock_target(d.target_id);
 select * into strict d from public.billing_native_dispatches where id=p_dispatch for update;
 if d.account_id<>owner_id or d.executor_token<>p_executor then raise exception 'native_source_mismatch'; end if;
 select * into strict part from public.billing_native_parts where dispatch_id=d.id and step_id=p_step_id for update;
 select * into strict r from public.ai_credit_requests where account_id=owner_id and request_id=part.request_id for update;
 if p_remote_id !~ '^[0-9]{1,30}$' or p_remote_id is null then raise exception 'native_receipt_invalid'; end if;
 select * into receipt from public.billing_native_receipts where dispatch_id=d.id and step_id=p_step_id;
 if found then
  if receipt.remote_post_id is distinct from p_remote_id then raise exception 'idempotency_conflict'; end if;
  return jsonb_build_object('receiptId',receipt.id,'achievedAt',receipt.achieved_at,'remotePostId',receipt.remote_post_id,'replayed',true);
 end if;
 if part.state<>'started' or part.actual_payload is null or r.status<>'unknown'
  or r.quote is distinct from part.quote or r.account_id<>part.account_id
  or exists(select 1 from public.billing_native_no_send ns where ns.request_record_id=r.id) then raise exception 'native_source_mismatch'; end if;
 select * into strict t from public.post_targets where id=d.target_id;
 if t.dispatch_state is distinct from jsonb_build_object('kind',part.plan_part->>'kind','index',(part.plan_part->>'index')::integer) then
  raise exception 'native_source_mismatch';
 end if;
 select 'https://x.com/'||regexp_replace(a.account_ref,'^@','')||'/status/'||p_remote_id into url
  from public.social_accounts a where a.id=t.account_id;
 insert into public.billing_native_receipts(account_id,dispatch_id,step_id,target_id,request_record_id,remote_post_id,permalink,parent_post_id,payload_fingerprint)
 values(owner_id,d.id,p_step_id,d.target_id,r.id,p_remote_id,url,part.actual_payload->>'reply_to',part.quote->>'payloadFingerprint')
 returning * into receipt;
 evidence_ref:='native-receipt:'||receipt.id;
 result_fingerprint:=encode(sha256(convert_to(part.actual_payload::text||':'||p_remote_id,'UTF8')),'hex');
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(evidence_ref,owner_id,'result',
  jsonb_build_object('kind','native_receipt','issuer','billing_native','requestRecordId',r.id,'payloadFingerprint',receipt.payload_fingerprint,
   'receiptId',receipt.id,'dispatchId',d.id,'generation',d.generation,'targetId',d.target_id,'stepId',p_step_id,'remotePostId',receipt.remote_post_id,
   'resultFingerprint',result_fingerprint,'completedAt',receipt.achieved_at));
 perform public.billing_finalize(owner_id,jsonb_build_object('requestId',part.request_id,
  'proof',jsonb_build_object('kind','native_receipt','evidenceRef',evidence_ref,'resultFingerprint',result_fingerprint,'completedAt',receipt.achieved_at)));
 update public.billing_native_parts set state='confirmed' where dispatch_id=d.id and step_id=p_step_id;
 step:=jsonb_build_object('kind',part.plan_part->>'kind','index',(part.plan_part->>'index')::integer,
  'remotePostId',receipt.remote_post_id,'permalink',url,'spendCents',1.5);
 if part.plan_part->>'kind'='first_comment' and d.plan->'productLinkWithheld'='true'::jsonb
  then step:=step||jsonb_build_object('productLinkWithheld',true); end if;
 update public.post_targets set segment_state=coalesce(segment_state,'[]')||jsonb_build_array(step),dispatch_state=null,
  remote_post_id=case when part.plan_part->>'index'='0' and part.plan_part->>'kind' in ('main','segment') then receipt.remote_post_id else remote_post_id end,
  permalink=case when part.plan_part->>'index'='0' and part.plan_part->>'kind' in ('main','segment') then url else permalink end
  where id=d.target_id;
 return jsonb_build_object('receiptId',receipt.id,'achievedAt',receipt.achieved_at,'remotePostId',receipt.remote_post_id,'replayed',false);
end $$;

create or replace function public.billing_cancel(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; ns public.billing_native_no_send; part public.billing_native_parts;
 d public.billing_native_dispatches; e public.ai_accounting_evidence; ref text;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if not found then raise exception 'request_not_found'; end if;
 if r.status in ('finalized','released','revoked') and r.resource='ai' and r.dispatch_evidence_ref is null
  then return private.billing_request_result(r,'replay'); end if;
 if r.resource<>'ai' or r.dispatch_evidence_ref is not null then
  ref:=p_input->>'evidenceRef';
  e:=private.billing_evidence(p_owner,ref,'no_send');
  select * into ns from public.billing_native_no_send where id::text=e.facts->>'nativeNoSendId' and account_id=p_owner for key share;
  if not found or ns.request_record_id<>r.id or ns.payload_fingerprint is distinct from r.quote->>'payloadFingerprint'
   or e.facts->>'requestRecordId' is distinct from r.id::text then raise exception 'evidence_mismatch'; end if;
  select * into strict part from public.billing_native_parts where dispatch_id=ns.dispatch_id and step_id=ns.step_id for update;
  select * into strict d from public.billing_native_dispatches where id=ns.dispatch_id for update;
  if d.account_id<>p_owner or d.target_id<>ns.target_id or part.account_id<>p_owner
   or part.request_id<>r.request_id or part.quote is distinct from r.quote or part.state<>'no_send'
   or r.dispatch_evidence_ref is distinct from 'native-dispatch:'||d.id
   or e.facts->>'dispatchId' is distinct from d.id::text or e.facts->>'generation' is distinct from d.generation::text
   or e.facts->>'targetId' is distinct from d.target_id::text or e.facts->>'stepId' is distinct from part.step_id
   or e.facts->>'payloadFingerprint' is distinct from ns.payload_fingerprint
   or (ns.reason='never_started' and part.started_at is not null)
   or (ns.reason='provider_rejected' and part.started_at is null)
   or exists(select 1 from public.billing_native_receipts receipt where receipt.request_record_id=r.id) then
   raise exception 'evidence_mismatch';
  end if;
 elsif p_input->>'reason'='user_cancelled' and r.status='reserved' and r.quote is not null and r.router_start_id is null then
  ref:='user-cancel:'||r.id;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,p_owner,'no_send',
   jsonb_build_object('requestRecordId',r.id,'reason','never_started','issuer','billing')) on conflict do nothing;
 else ref:=p_input->>'evidenceRef';
 end if;
 return private.billing_terminal(p_owner,r.request_id,false,ref);
end $$;

create or replace function public.billing_reconcile(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; r public.ai_credit_requests; member public.ai_billing_release_members;
 paid_proof public.ai_accounting_evidence; transition jsonb;
 evidence jsonb:=p_input->'evidence'; response jsonb; ids uuid[];
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 select * into e from public.ai_accounting_evidence where account_id=p_owner and ref=evidence->>'evidenceRef' for key share;
 if not found then raise exception 'evidence_unavailable'; end if;
 if e.facts->>'issuer' is distinct from evidence->>'issuer' then raise exception 'evidence_mismatch'; end if;
 if p_input->>'orderId' is not null and e.facts->>'orderId' is distinct from p_input->>'orderId' then raise exception 'evidence_mismatch'; end if;
 if evidence->>'kind' in ('ai_committed','ai_not_committed','native_confirmed_success','native_confirmed_no_send') then
  select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId';
  if found and (r.resource<>'ai' or r.dispatch_evidence_ref is not null) then
   if evidence->>'kind'='native_confirmed_no_send' and e.kind='no_send' then
    return public.billing_cancel(p_owner,jsonb_build_object('requestId',r.request_id,
     'reason','confirmed_no_send','evidenceRef',e.ref));
   elsif evidence->>'kind'<>'native_confirmed_success' then
    raise exception 'evidence_mismatch';
   end if;
  end if;
 end if;
 if evidence->>'kind'='provider_order' and e.kind='paid_order' then
  return public.billing_apply_paid_package(p_owner,e.facts||jsonb_build_object('evidenceRef',e.ref));
 elsif evidence->>'kind'='starter_lifecycle' and e.kind in ('permanent_create','permanent_convert') then
  return public.billing_grant_starter(p_owner,jsonb_build_object('authority',e.kind,'lifecycleRef',e.ref));
 elsif evidence->>'kind'='provider_refund' and e.kind='refund' then
  if e.facts->>'holdId' is not null then
   response:=public.billing_resolve_paid_refund(p_owner,e.facts||jsonb_build_object('evidenceRef',e.ref));
   select array_agg(value::uuid) into ids from jsonb_array_elements_text(response->'grantIds');
   return private.billing_grant_result(p_owner,coalesce(ids,'{}'::uuid[]),'preserved');
  elsif e.facts->>'outcome'='confirmed_refund' then
   return public.billing_revoke_paid_package(p_owner,jsonb_build_object('orderId',e.facts->>'orderId',
    'refundOrRevokeId',e.facts->>'providerRefundId','holdId',null,'confirmedEvidenceRef',e.ref,'issuer',e.facts->>'issuer'));
  else raise exception 'reconciliation_required'; end if;
 elsif evidence->>'kind'='legacy_exit' and e.kind='legacy_exit' then
  select * into member from public.ai_billing_release_members where account_id=p_owner and legacy_proof_ref=e.facts->>'originalProofRef';
  if not found then raise exception 'cohort_mismatch'; end if;
  if e.facts->>'kind'='mapped_renewal' then
   select * into paid_proof from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
    and facts->>'orderId'=e.facts->>'orderId' order by ref limit 1 for key share;
   if not found then raise exception 'evidence_unavailable'; end if;
   return public.billing_apply_paid_package(p_owner,paid_proof.facts||jsonb_build_object('evidenceRef',paid_proof.ref));
  else
   transition:=jsonb_build_object('kind',e.facts->>'kind','originalProofRef',e.facts->>'originalProofRef',
    'subscriptionId',e.facts->>'subscriptionId','endedAt',e.facts->>'endedAt',
    'providerObservedAt',e.facts->>'providerObservedAt','evidenceRef',e.ref);
  end if;
  return private.billing_free_launch_init(p_owner,jsonb_build_object('initializerKind','billing_v2_free_launch',
   'cohortRef',member.release_ref,'transitionRef',transition));
 elsif evidence->>'kind' in ('ai_committed','native_confirmed_success') and e.kind='result' then
  if e.facts->>'kind' is distinct from (case evidence->>'kind' when 'ai_committed' then 'ai_result' else 'native_receipt' end) then raise exception 'evidence_mismatch'; end if;
  return private.billing_terminal(p_owner,p_input->>'requestId',true,e.ref);
 elsif evidence->>'kind'='native_confirmed_no_send' and e.kind='no_send' then
  return public.billing_cancel(p_owner,jsonb_build_object('requestId',p_input->>'requestId',
   'reason','confirmed_no_send','evidenceRef',e.ref));
 elsif evidence->>'kind'='ai_not_committed' and e.kind='no_send' then
  return private.billing_terminal(p_owner,p_input->>'requestId',false,e.ref);
 end if;
 raise exception 'reconciliation_required';
end $$;

create function private.billing_native_issue_no_send(p_dispatch uuid,p_step text,p_rejection text default null) returns void
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part public.billing_native_parts; r public.ai_credit_requests;
 ns public.billing_native_no_send; ref text; t public.post_targets;
begin
 select * into strict d from public.billing_native_dispatches where id=p_dispatch for update;
 perform private.billing_lock_owner(d.account_id);
 select * into strict part from public.billing_native_parts where dispatch_id=d.id and step_id=p_step for update;
 select * into strict r from public.ai_credit_requests where account_id=d.account_id and request_id=part.request_id for update;
 if part.state in ('confirmed','no_send') then return; end if;
 if exists(select 1 from public.billing_native_receipts receipt where receipt.request_record_id=r.id) then raise exception 'native_no_send_unproven'; end if;
 select * into strict t from public.post_targets where id=d.target_id for update;
 if p_rejection is null then
  if part.state<>'reserved' or part.started_at is not null or part.actual_payload is not null or r.status<>'reserved'
   then raise exception 'native_no_send_unproven'; end if;
 else
  if p_rejection not in ('x_auth','x_bad_request','x_duplicate','x_rate_limited') or part.state<>'started'
   or part.started_at is null or r.status<>'unknown'
   or t.dispatch_state is distinct from jsonb_build_object('kind',part.plan_part->>'kind','index',(part.plan_part->>'index')::integer)
   then raise exception 'native_no_send_unproven'; end if;
 end if;
 insert into public.billing_native_no_send(account_id,dispatch_id,step_id,target_id,request_record_id,payload_fingerprint,reason,provider_error_code)
 values(d.account_id,d.id,part.step_id,d.target_id,r.id,part.quote->>'payloadFingerprint',
  case when p_rejection is null then 'never_started' else 'provider_rejected' end,p_rejection) returning * into ns;
 update public.billing_native_parts set state='no_send' where dispatch_id=d.id and step_id=p_step;
 ref:='native-no-send:'||ns.id;
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,d.account_id,'no_send',
  jsonb_build_object('nativeNoSendId',ns.id,'requestRecordId',r.id,'dispatchId',d.id,'generation',d.generation,
   'targetId',d.target_id,'stepId',part.step_id,'payloadFingerprint',ns.payload_fingerprint,'reason',ns.reason,'issuer','billing_native'));
 perform public.billing_cancel(d.account_id,jsonb_build_object('requestId',part.request_id,'reason','confirmed_no_send','evidenceRef',ref));
 if p_rejection is not null then update public.post_targets set dispatch_state=null where id=d.target_id; end if;
end $$;

create function public.billing_native_complete_no_write(p_dispatch uuid,p_executor uuid,p_step_id text,p_synthetic_id text) returns void
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part public.billing_native_parts; step jsonb; url text;
begin
 select * into strict d from public.billing_native_dispatches where id=p_dispatch;
 perform private.billing_native_lock_target(d.target_id);
 select * into strict d from public.billing_native_dispatches where id=p_dispatch for update;
 select * into strict part from public.billing_native_parts where dispatch_id=d.id and step_id=p_step_id for update;
 if d.executor_token<>p_executor or d.state<>'admitted' or part.state<>'reserved'
  or part.started_at is not null or part.actual_payload is not null
  or p_synthetic_id is null or p_synthetic_id not like 'fake-%'
  or not exists(select 1 from public.post_targets t where t.id=d.target_id
   and t.dispatch_state=jsonb_build_object('kind',part.plan_part->>'kind','index',(part.plan_part->>'index')::integer))
  then raise exception 'native_no_send_unproven'; end if;
 perform private.billing_native_issue_no_send(d.id,p_step_id);
 url:=case when p_synthetic_id like 'fake-x-%' then 'https://fake.local/x/'||p_synthetic_id else null end;
 step:=jsonb_build_object('kind',part.plan_part->>'kind','index',(part.plan_part->>'index')::integer,'remotePostId',p_synthetic_id);
 if url is not null then step:=step||jsonb_build_object('permalink',url); end if;
 if part.plan_part->>'kind'='first_comment' and d.plan->'productLinkWithheld'='true'::jsonb
  then step:=step||jsonb_build_object('productLinkWithheld',true); end if;
 update public.post_targets set segment_state=coalesce(segment_state,'[]')||jsonb_build_array(step),dispatch_state=null,
  remote_post_id=case when part.plan_part->>'index'='0' and part.plan_part->>'kind' in ('main','segment') then p_synthetic_id else remote_post_id end,
  permalink=case when part.plan_part->>'index'='0' and part.plan_part->>'kind' in ('main','segment') then url else permalink end
  where id=d.target_id;
end $$;

create function public.billing_native_reject(p_dispatch uuid,p_executor uuid,p_step text,p_code text) returns void
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part public.billing_native_parts; t public.post_targets;
begin
 select * into strict d from public.billing_native_dispatches where id=p_dispatch;
 perform private.billing_native_lock_target(d.target_id);
 select * into strict d from public.billing_native_dispatches where id=p_dispatch for update;
 if d.executor_token<>p_executor or d.state<>'admitted' then raise exception 'native_source_mismatch'; end if;
 if p_code is null or p_code not in ('x_auth','x_bad_request','x_duplicate','x_rate_limited')
  then raise exception 'native_no_send_unproven'; end if;
 select * into strict part from public.billing_native_parts where dispatch_id=d.id and step_id=p_step for update;
 select * into strict t from public.post_targets where id=d.target_id;
 if part.state='reserved' and part.started_at is null and part.actual_payload is null
  and t.dispatch_state=jsonb_build_object('kind',part.plan_part->>'kind','index',(part.plan_part->>'index')::integer) then
  perform private.billing_native_issue_no_send(d.id,p_step);
  update public.post_targets set dispatch_state=null where id=d.target_id;
 else
  perform private.billing_native_issue_no_send(d.id,p_step,p_code);
 end if;
end $$;

create function public.billing_native_close_unstarted(p_dispatch uuid,p_executor uuid) returns void
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part record;
begin
 select * into strict d from public.billing_native_dispatches where id=p_dispatch;
 perform private.billing_native_lock_target(d.target_id);
 select * into strict d from public.billing_native_dispatches where id=p_dispatch for update;
 if d.executor_token<>p_executor then raise exception 'native_source_mismatch'; end if;
 for part in select step_id from public.billing_native_parts where dispatch_id=d.id and state='reserved' order by step_id loop
  perform private.billing_native_issue_no_send(d.id,part.step_id);
 end loop;
 if not exists(select 1 from public.billing_native_parts where dispatch_id=d.id and state in ('reserved','started')) then
  update public.billing_native_dispatches set state='closed' where id=d.id;
 end if;
end $$;

create function private.billing_native_explicit_resume(p_target uuid) returns void
language plpgsql security definer set search_path='' as $$
declare d public.billing_native_dispatches; part record; t public.post_targets;
begin
 perform private.billing_native_lock_target(p_target);
 select * into strict t from public.post_targets where id=p_target;
 select * into d from public.billing_native_dispatches where target_id=p_target order by generation desc limit 1 for update;
 if not found then return; end if;
 if t.payload is distinct from d.frozen_payload then raise exception 'native_payload_changed'; end if;
 if exists(select 1 from public.billing_native_parts where dispatch_id=d.id and state='started') then
  raise exception 'native_outcome_unknown';
 end if;
 if d.state='quota_blocked' then
  if t.error_code is distinct from 'native_quota_exhausted'
   or exists(select 1 from public.billing_native_parts where dispatch_id=d.id)
   then raise exception 'native_resume_refused'; end if;
 elsif d.state='admitted' then
  for part in select step_id from public.billing_native_parts where dispatch_id=d.id and state='reserved' order by step_id loop
   perform private.billing_native_issue_no_send(d.id,part.step_id);
  end loop;
 end if;
 update public.billing_native_dispatches set state='closed' where id=d.id;
end $$;

create or replace function public.claim_retry_target(p_target_id uuid,p_new_account_id uuid)
returns public.post_targets language plpgsql security definer set search_path='' as $$
declare v_target public.post_targets; v_post public.posts; v_old_account public.social_accounts;
 v_new_account public.social_accounts; v_old_x_id text; v_new_x_id text; r public.post_targets;
begin
 perform private.billing_native_lock_target(p_target_id);
 select * into strict v_target from public.post_targets where id=p_target_id;
 select * into strict v_post from public.posts where id=v_target.post_id;
 if v_post.status not in ('done','publishing')
  and not (v_post.status='blocked' and v_target.error_code='native_quota_exhausted') then raise exception 'retry_rejected_blocked'; end if;
 if v_target.status not in ('failed','skipped') or v_target.dispatch_state is not null
  or v_target.error_code='publish_outcome_unknown' then raise exception 'retry_target_not_eligible'; end if;
 select * into v_old_account from public.social_accounts where id=v_target.account_id;
 select * into v_new_account from public.social_accounts where id=p_new_account_id;
 if v_old_account.id is null or v_new_account.id is null or v_old_account.workspace_id<>v_post.workspace_id
  or v_new_account.workspace_id<>v_post.workspace_id or v_old_account.platform<>v_target.platform
  or v_new_account.platform<>v_target.platform or v_new_account.disconnected_at is not null or v_new_account.status='expired'
  then raise exception 'retry_account_identity_unproven'; end if;
 v_old_x_id:=nullif(v_old_account.meta->>'xUserId',''); v_new_x_id:=nullif(v_new_account.meta->>'xUserId','');
 if v_target.platform='x' and (v_old_x_id is null or v_new_x_id is null) then raise exception 'retry_account_identity_unproven'; end if;
 if v_target.platform='x' and v_old_x_id<>v_new_x_id then raise exception 'retry_different_x_account'; end if;
 perform private.billing_native_explicit_resume(p_target_id);
 update public.posts set status='publishing' where id=v_target.post_id and status in ('done','blocked');
 update public.post_targets set status='publishing',account_id=p_new_account_id,attempt_count=0,error_code=null,error_message=null
  where id=p_target_id and status in ('failed','skipped') returning * into r;
 return r;
end $$;

create or replace function private.post_schedule_proven_not_sent(p_code text) returns boolean
language sql immutable set search_path='' as $$
 select p_code in ('validation','rate_limited','account_disconnected','account_expired','billing',
  'x_auth','x_bad_request','x_duplicate','x_rate_limited','x_media_capability_missing','native_quota_exhausted');
$$;

create or replace function public.claim_post_schedule_publish_now(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_plan_id uuid,
 p_expected_plan_revision integer,p_action_id text,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path='' as $$
declare v_plan public.post_schedule_plans; v_post public.posts; v_account public.social_accounts;
 v_action public.post_schedule_actions; v_request_digest text; v_claimed uuid;
begin
 v_request_digest:=md5(jsonb_build_object('operation','publishNow','projectId',p_project_id,
  'planId',p_plan_id,'expectedPlanRevision',p_expected_plan_revision)::text);
 select * into v_plan from public.post_schedule_plans where id=p_plan_id and user_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id;
 if not found then raise exception 'schedule_not_found'; end if;
 perform private.billing_lock_owner(p_user_id); perform private.billing_permanent(p_user_id);
 perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text,0));
 select * into v_post from public.posts where id=v_plan.post_id for update;
 if not found then raise exception 'schedule_not_found'; end if;
 select * into v_action from public.post_schedule_actions where user_id=p_user_id and action_id=p_action_id;
 if found then
  if v_action.request_digest<>v_request_digest then raise exception 'schedule_action_conflict'; end if;
  return jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,'replayed',true);
 end if;
 select * into v_plan from public.post_schedule_plans where id=p_plan_id for update;
 if v_plan.plan_revision<>p_expected_plan_revision or v_plan.lifecycle not in ('scheduled','missed')
  then raise exception 'schedule_revision_conflict'; end if;
 perform private.assert_post_schedule_mutable(v_post);
 select * into v_account from public.social_accounts where id=v_plan.account_id;
 if not found or v_account.disconnected_at is not null or v_account.status='expired' then raise exception 'schedule_account_not_ready'; end if;
 if exists(select 1 from public.post_image_refs r join public.post_image_assets i on i.id=r.asset_id
  where r.post_id=v_plan.post_id and (i.state<>'ready' or i.user_id<>p_user_id or i.workspace_id<>p_workspace_id or i.project_id<>p_project_id))
  then raise exception 'schedule_asset_not_ready'; end if;
 update public.posts set status='publishing',claimed_at=p_now where id=v_plan.post_id and status='scheduled' returning id into v_claimed;
 if v_claimed is null then raise exception 'schedule_claimed'; end if;
 update public.post_targets set status='queued' where post_id=v_plan.post_id and status='queued';
 update public.post_schedule_plans set lifecycle='scheduled',instant_utc=p_now,plan_revision=plan_revision+1 where id=p_plan_id;
 insert into public.post_schedule_actions(user_id,action_id,operation,request_digest,result)
  values(p_user_id,p_action_id,'publishNow',v_request_digest,jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,
   'projectId',p_project_id,'expectedPlanRevision',p_expected_plan_revision));
 return jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,'replayed',false);
end $$;

create or replace function public.claim_post_schedule_retry(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_plan_id uuid,
 p_expected_plan_revision integer,p_action_id text,p_remaining boolean,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path='' as $$
declare v_plan public.post_schedule_plans; v_post public.posts; v_target public.post_targets;
 v_account public.social_accounts; v_action public.post_schedule_actions; v_request_digest text; v_partial boolean;
begin
 v_request_digest:=md5(jsonb_build_object('operation',case when p_remaining then 'retryRemaining' else 'retry' end,
  'projectId',p_project_id,'planId',p_plan_id,'expectedPlanRevision',p_expected_plan_revision)::text);
 select * into v_plan from public.post_schedule_plans where id=p_plan_id and user_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id;
 if not found then raise exception 'schedule_not_found'; end if;
 perform private.billing_lock_owner(p_user_id); perform private.billing_permanent(p_user_id);
 perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text,0));
 select * into v_post from public.posts where id=v_plan.post_id for update;
 if not found then raise exception 'schedule_not_found'; end if;
 select * into v_action from public.post_schedule_actions where user_id=p_user_id and action_id=p_action_id;
 if found then
  if v_action.request_digest<>v_request_digest then raise exception 'schedule_action_conflict'; end if;
  return jsonb_build_object('planId',p_plan_id,'targetId',v_action.result->>'targetId','replayed',true);
 end if;
 select * into v_plan from public.post_schedule_plans where id=p_plan_id for update;
 if v_plan.plan_revision<>p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
 select * into v_target from public.post_targets where post_id=v_plan.post_id order by created_at limit 1 for update;
 if not found then raise exception 'schedule_revision_conflict'; end if;
 if v_target.account_id<>v_plan.account_id then raise exception 'schedule_account_not_ready'; end if;
 if v_target.dispatch_state is not null or v_target.error_code='publish_outcome_unknown' then raise exception 'schedule_outcome_unknown'; end if;
 v_partial:=v_target.status='published' and v_target.error_code='first_comment_failed';
 if p_remaining then
  if not (v_partial or (private.post_schedule_safe_pre_dispatch(v_target) and coalesce(jsonb_array_length(v_target.segment_state),0)>0))
   then raise exception 'schedule_claimed'; end if;
 else
  if not private.post_schedule_safe_pre_dispatch(v_target) then raise exception 'schedule_claimed'; end if;
 end if;
 select * into v_account from public.social_accounts where id=v_plan.account_id;
 if not found or v_account.disconnected_at is not null or v_account.status='expired' then raise exception 'schedule_account_not_ready'; end if;
 perform private.billing_native_explicit_resume(v_target.id);
 update public.posts set status='publishing',claimed_at=p_now where id=v_plan.post_id;
 update public.post_targets set status='publishing',error_code=null,error_message=null where id=v_target.id;
 insert into public.post_schedule_actions(user_id,action_id,operation,request_digest,result)
  values(p_user_id,p_action_id,case when p_remaining then 'retryRemaining' else 'retry' end,v_request_digest,
   jsonb_build_object('planId',p_plan_id,'targetId',v_target.id,'projectId',p_project_id,'expectedPlanRevision',p_expected_plan_revision));
 return jsonb_build_object('planId',p_plan_id,'targetId',v_target.id,'replayed',false);
end $$;
drop function private.post_schedule_billing_ready(uuid,timestamptz);

create or replace function public.claim_due_posts(p_now timestamptz) returns setof uuid
language plpgsql security definer set search_path='' as $$
declare rec record; v_stale constant interval:=interval '10 minutes'; v_late constant interval:=interval '15 minutes';
begin
 update public.post_schedule_plans pl set lifecycle='missed',plan_revision=pl.plan_revision+1
  where pl.lifecycle='scheduled' and pl.instant_utc<p_now-v_late
   and not exists(select 1 from public.post_targets t where t.post_id=pl.post_id
    and (t.dispatch_state is not null or coalesce(jsonb_array_length(t.segment_state),0)>0 or t.status in ('publishing','published')))
   and exists(select 1 from public.posts p where p.id=pl.post_id and p.status='scheduled');
 update public.post_targets t set status='failed',error_code='publish_outcome_unknown',
  error_message='The publication outcome is not confirmed. Do not resend this Post.'
  where t.status in ('publishing','queued') and t.dispatch_state is not null and t.updated_at<p_now-v_stale
   and exists(select 1 from public.posts p where p.id=t.post_id and p.status='publishing' and p.claimed_at<p_now-v_stale);
 for rec in select p.id from public.posts p where p.status='publishing' and p.claimed_at<p_now-v_stale
  and not exists(select 1 from public.post_targets t where t.post_id=p.id and t.status not in ('published','failed','skipped')) loop
  perform public.resolve_post_status(rec.id);
 end loop;
 for rec in update public.posts p set status='publishing',claimed_at=p_now where p.id in (
  select cand.id from public.posts cand join public.workspaces w on w.id=cand.workspace_id
   join auth.users owner on owner.id=w.owner_id and owner.is_anonymous=false
   where ((cand.status='scheduled' and cand.scheduled_at<=p_now) or
    (cand.status='publishing' and cand.claimed_at<p_now-v_stale and exists(
     select 1 from public.post_targets t where t.post_id=cand.id and t.status not in ('published','failed','skipped'))))
    and not exists(select 1 from public.post_schedule_plans pl where pl.post_id=cand.id and pl.lifecycle<>'scheduled')
    and not exists(select 1 from public.billing_native_dispatches d join public.post_targets t on t.id=d.target_id
     where t.post_id=cand.id and d.state in ('admitted','quota_blocked'))
   for update of cand skip locked
 ) returning p.id loop
  update public.post_targets set status='queued' where post_id=rec.id and status='publishing' and updated_at<p_now-v_stale;
  return next rec.id;
 end loop;
 return;
end $$;

create or replace function public.settle_composer_entry_failure(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_post_id uuid
) returns boolean language plpgsql security definer set search_path='' as $$
declare v_post public.posts; v_target public.post_targets;
begin
 perform private.billing_lock_owner(p_user_id);
 select * into v_post from public.posts where id=p_post_id and author_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id for update;
 if not found or v_post.composer_parts is null or v_post.status not in ('publishing','done') then return false; end if;
 select * into v_target from public.post_targets where post_id=p_post_id order by created_at limit 1 for update;
 if not found or v_target.status not in ('failed','skipped') or v_target.dispatch_state is not null
  or coalesce(jsonb_array_length(v_target.segment_state),0)>0 or v_target.remote_post_id is not null
  or v_target.error_code in ('publish_outcome_unknown','native_quota_exhausted')
  or exists(select 1 from public.billing_native_dispatches d where d.target_id=v_target.id and d.state<>'closed')
  or exists(select 1 from public.billing_native_parts part join public.billing_native_dispatches d on d.id=part.dispatch_id
   where d.target_id=v_target.id and part.state in ('reserved','started'))
  then return false; end if;
 update public.post_schedule_plans set lifecycle='canceled',plan_revision=plan_revision+1 where post_id=p_post_id and lifecycle<>'canceled';
 delete from public.post_targets where id=v_target.id;
 delete from public.composer_publish_previews where post_id=p_post_id;
 update public.posts set status='draft',scheduled_at=null,claimed_at=null,updated_at=now(),
  composer_last_error=coalesce(nullif(btrim(v_target.error_message),''),v_target.error_code,'publish_failed') where id=p_post_id;
 return true;
end $$;

create or replace function public.list_composer_entries(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_tab text,p_offset integer,p_limit integer
) returns jsonb language sql stable security definer set search_path='' as $$
 with owned as (
  select p.id,p.updated_at,p.scheduled_at,t.published_at,
   case
    when t.status::text='failed' and t.error_code='native_quota_exhausted' then 'failed'
    when p.status::text in ('draft','pending_approval','changes_requested','approved','blocked') then 'drafts'
    when p.status::text='scheduled' then 'scheduled'
    when t.status::text='published' then 'sent'
    when t.status::text in ('failed','skipped') then 'failed'
    when p.status::text='done' then 'sent'
    else 'scheduled'
   end as tab
  from public.posts p left join lateral (
   select target.status,target.published_at,target.error_code from public.post_targets target
    where target.post_id=p.id order by target.created_at limit 1
  ) t on true where p.author_id=p_user_id and p.workspace_id=p_workspace_id and p.project_id=p_project_id
 ), ranked as (
  select id,row_number() over (order by
   (case when p_tab in ('drafts','failed') then updated_at end) desc,
   (case when p_tab='scheduled' then scheduled_at end) asc nulls last,
   (case when p_tab='sent' then published_at end) desc nulls last,id) as position
  from owned where tab=p_tab
 ) select jsonb_build_object(
  'ids',(select coalesce(jsonb_agg(id order by position),'[]'::jsonb) from ranked where position>p_offset and position<=p_offset+p_limit),
  'counts',jsonb_build_object('drafts',(select count(*) from owned where tab='drafts'),
   'scheduled',(select count(*) from owned where tab='scheduled'),'sent',(select count(*) from owned where tab='sent'),
   'failed',(select count(*) from owned where tab='failed')));
$$;

do $$
declare item record;
begin
 for item in select c.oid::regclass as relation from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relname in ('billing_native_dispatches','billing_native_parts',
   'billing_native_receipts','billing_native_no_send','billing_native_schedule_transitions') loop
  execute format('alter table %s owner to postgres',item.relation);
  execute format('alter table %s enable row level security',item.relation);
  execute format('revoke all on table %s from public,anon,authenticated,service_role',item.relation);
  execute format('grant select on table %s to service_role',item.relation);
 end loop;
 for item in select p.oid::regprocedure as signature,n.nspname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where (n.nspname in ('public','private') and p.proname like 'billing_native_%')
   or (n.nspname='public' and p.proname in ('billing_cancel','claim_retry_target','claim_post_schedule_publish_now','claim_post_schedule_retry','claim_due_posts','settle_composer_entry_failure'))
   or (n.nspname='private' and p.proname='post_schedule_proven_not_sent') loop
  execute format('alter function %s owner to postgres',item.signature);
  execute format('revoke all on function %s from public,anon,authenticated,service_role',item.signature);
  if item.nspname='public' then execute format('grant execute on function %s to service_role',item.signature); end if;
 end loop;
end $$;
commit;
