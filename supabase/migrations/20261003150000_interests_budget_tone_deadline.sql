alter table public.context_interests drop constraint context_interests_code_check;
alter table public.context_interests add constraint context_interests_code_check
 check (code in ('corpus_collecting','corpus_unavailable','storage_unavailable','llm_unavailable','rate_limited'));

create or replace function public.context_interests_transition(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.context_interests%rowtype; account_x text; selected text[]; state text;
begin
 select a.meta->>'xUserId' into account_x from public.social_accounts a
 where a.workspace_id=p_workspace and a.platform='x' and a.disconnected_at is null for share;
 if account_x is distinct from p_x or not exists(select 1 from public.workspaces w join public.projects p on p.workspace_id=w.id
   where w.id=p_workspace and w.owner_id=p_user and p.id=p_project) then
  return jsonb_build_object('result','stale');
 end if;
 if p_action='admit' then
  select * into r from public.context_interests where workspace_id=p_workspace and x_user_id=p_x for update;
  if not found or r.status<>'active' or r.token is distinct from (p_data->>'token')::uuid
   or r.revision is distinct from (p_data->>'revision')::integer or r.deadline_at is null
   or r.deadline_at<=clock_timestamp() then return jsonb_build_object('result','stale'); end if;
  return jsonb_build_object('result','admitted');
 end if;
 if p_action in ('claim','save') then
  insert into public.context_interests(workspace_id,x_user_id) values(p_workspace,p_x) on conflict do nothing;
 end if;
 select * into r from public.context_interests where workspace_id=p_workspace and x_user_id=p_x for update;
 if not found then return jsonb_build_object('result','stale'); end if;
 if p_action='claim' then
  if r.initialized and coalesce((p_data->>'refresh')::boolean,false)=false then return jsonb_build_object('result','initialized'); end if;
  if r.status='active' and r.deadline_at>clock_timestamp() then return jsonb_build_object('result','busy'); end if;
  update public.context_interests set token=gen_random_uuid(),deadline_at=clock_timestamp()+interval '300 seconds',status='active',code=null
   where workspace_id=p_workspace and x_user_id=p_x returning * into r;
  return jsonb_build_object('result','claimed','token',r.token,'revision',r.revision,'remainingMs',floor(extract(epoch from (r.deadline_at-clock_timestamp()))*1000));
 elsif p_action='install' then
  if r.revision is distinct from (p_data->>'revision')::integer or r.token is distinct from (p_data->>'token')::uuid
   or r.status<>'active' or r.deadline_at is null or r.deadline_at<=clock_timestamp() then return jsonb_build_object('result','stale'); end if;
 elsif p_action not in ('save','admit') then raise exception 'context_interests_invalid_action'; end if;
 state:=case when p_action='save' then 'ready' else p_data->>'status' end;
 if state not in ('ready','partial','pending','unavailable') then raise exception 'context_interests_invalid_status'; end if;
 if state in ('ready','partial') then
  if jsonb_typeof(p_data->'labels') is distinct from 'array' then raise exception 'context_interests_invalid_labels'; end if;
  selected:=array(select jsonb_array_elements_text(p_data->'labels'));
  if cardinality(selected)<>(select count(distinct value) from unnest(selected) value)
   or (p_action='install' and cardinality(selected)>6) then raise exception 'context_interests_invalid_labels'; end if;
 end if;
 update public.context_interests set labels=case when state in ('ready','partial') then selected else labels end,
  source=case when p_action='save' then 'manual' when state in ('ready','partial') then 'inferred' else source end,
  initialized=case when state in ('ready','partial') then true else initialized end,
  revision=revision+case when state in ('ready','partial') then 1 else 0 end,
  token=null,deadline_at=null,status=state,code=case when state in ('ready','partial') then null else p_data->>'code' end
  where workspace_id=p_workspace and x_user_id=p_x;
 return jsonb_build_object('result',case when p_action='save' then 'saved' else 'installed' end);
end $$;
revoke all on function public.context_interests_transition(uuid,uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.context_interests_transition(uuid,uuid,uuid,text,text,jsonb) to service_role;

create or replace function public.claim_x_voice_tone_attempt(p_workspace_id uuid,p_operation_id uuid,p_now timestamptz)
returns table(operation_id uuid,attempt_kind text,attempt_number integer,account_id text,handle text,source_kind text)
language plpgsql security definer set search_path='' as $$
declare v_profile public.tone_profiles%rowtype; v_kind text; v_number integer; v_current_matches boolean; connection_id uuid; account_x text;
begin
 if p_operation_id is null or p_now is null then raise exception 'x_voice_attempt_identity_required'; end if;
 select a.id,a.meta->>'xUserId' into connection_id,account_x from public.social_accounts a
  where a.workspace_id=p_workspace_id and a.platform='x' and a.disconnected_at is null
   and exists(select 1 from public.tone_profiles t where t.workspace_id=p_workspace_id and t.x_voice_source_kind='publishing_account') for share;
 select * into v_profile from public.tone_profiles t where t.workspace_id=p_workspace_id for update;
 if not found or v_profile.x_voice_account_id is null or v_profile.x_voice_handle is null
  or v_profile.x_voice_source_kind is null or v_profile.x_voice_opted_out_at is not null then return; end if;
 if v_profile.x_voice_source_kind='publishing_account' and (connection_id is null
  or v_profile.source not in ('none','detected') or v_profile.x_voice_account_id is distinct from account_x) then return; end if;
 if v_profile.active_operation_id is not null then
  if v_profile.active_attempted_at>p_now-interval '1 minute' then return; end if;
  update public.tone_profiles t set active_operation_id=null,active_attempt_kind=null,active_attempted_at=null,active_x_connection_id=null,active_x_deadline_at=null where t.workspace_id=p_workspace_id;
 end if;
 v_current_matches:=v_profile.source='detected' and v_profile.detected_at is not null
  and v_profile.detected_x_account_id=v_profile.x_voice_account_id and v_profile.detected_x_source_kind=v_profile.x_voice_source_kind;
 if not v_current_matches then
  if v_profile.initial_attempt_count>=3 or (v_profile.initial_retry_after is not null and v_profile.initial_retry_after>p_now) then return; end if;
  v_kind:='initial'; v_number:=v_profile.initial_attempt_count+1;
  update public.tone_profiles t set initial_attempt_count=v_number,attempted_at=p_now,active_operation_id=p_operation_id,
   active_attempt_kind=v_kind,active_attempted_at=p_now,
   active_x_connection_id=case when v_profile.x_voice_source_kind='publishing_account' then connection_id else null end,
   active_x_deadline_at=case when v_profile.x_voice_source_kind='publishing_account' then clock_timestamp()+interval '90 seconds' else null end where t.workspace_id=p_workspace_id;
 else
  if v_profile.detected_at>p_now-interval '30 days' or (v_profile.refresh_last_attempt_at is not null and v_profile.refresh_last_attempt_at>p_now-interval '30 days') then return; end if;
  v_kind:='refresh'; v_number:=v_profile.initial_attempt_count+v_profile.refresh_attempt_count+1;
  update public.tone_profiles t set refresh_attempt_count=t.refresh_attempt_count+1,refresh_last_attempt_at=p_now,attempted_at=p_now,
   active_operation_id=p_operation_id,active_attempt_kind=v_kind,active_attempted_at=p_now,
   active_x_connection_id=case when v_profile.x_voice_source_kind='publishing_account' then connection_id else null end,
   active_x_deadline_at=case when v_profile.x_voice_source_kind='publishing_account' then clock_timestamp()+interval '90 seconds' else null end where t.workspace_id=p_workspace_id;
 end if;
 return query select p_operation_id,v_kind,v_number,v_profile.x_voice_account_id,v_profile.x_voice_handle,v_profile.x_voice_source_kind;
end $$;

revoke all on function public.claim_x_voice_tone_attempt(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_x_voice_tone_attempt(uuid, uuid, timestamptz) to service_role;
