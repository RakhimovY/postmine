
alter table public.tone_profiles
  add column audience text,
  add column style_vocabulary text,
  add column audience_edited boolean not null default false,
  add column style_vocabulary_edited boolean not null default false,
  add column style_overwrite_operation_id uuid,
  add column style_regenerated_at timestamptz,
  add constraint tone_profiles_audience_length_check check (audience is null or char_length(audience) <= 600),
  add constraint tone_profiles_style_vocabulary_length_check check (style_vocabulary is null or char_length(style_vocabulary) <= 1000);

drop function public.claim_x_voice_tone_attempt(uuid, uuid, timestamptz);
create function public.claim_x_voice_tone_attempt(p_workspace_id uuid,p_operation_id uuid,p_now timestamptz,
 p_manual boolean default false,p_overwrite boolean default false)
returns table(operation_id uuid,attempt_kind text,attempt_number integer,account_id text,handle text,source_kind text)
language plpgsql security definer set search_path='' as $$
declare v_profile public.tone_profiles%rowtype; v_kind text; v_number integer; v_current_matches boolean; connection_id uuid; account_x text;
begin
 if p_operation_id is null or p_now is null or p_manual is null or p_overwrite is null then raise exception 'x_voice_attempt_identity_required'; end if;
 select a.id,a.meta->>'xUserId' into connection_id,account_x from public.social_accounts a
  where a.workspace_id=p_workspace_id and a.platform='x' and a.disconnected_at is null
   and exists(select 1 from public.tone_profiles t where t.workspace_id=p_workspace_id and t.x_voice_source_kind='publishing_account') for share;
 select * into v_profile from public.tone_profiles t where t.workspace_id=p_workspace_id for update;
 if not found or v_profile.x_voice_account_id is null or v_profile.x_voice_handle is null
  or v_profile.x_voice_source_kind is null or v_profile.x_voice_opted_out_at is not null then return; end if;
 if v_profile.x_voice_source_kind='publishing_account' and (connection_id is null
  or v_profile.source not in ('none','detected') or v_profile.x_voice_account_id is distinct from account_x) then return; end if;
 if p_manual and v_profile.style_regenerated_at is not null and v_profile.style_regenerated_at>p_now-interval '24 hours' then return; end if;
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
  if not p_manual and (v_profile.detected_at>p_now-interval '30 days' or (v_profile.refresh_last_attempt_at is not null and v_profile.refresh_last_attempt_at>p_now-interval '30 days')) then return; end if;
  v_kind:='refresh'; v_number:=v_profile.initial_attempt_count+v_profile.refresh_attempt_count+1;
  update public.tone_profiles t set refresh_attempt_count=t.refresh_attempt_count+1,refresh_last_attempt_at=p_now,attempted_at=p_now,
   active_operation_id=p_operation_id,active_attempt_kind=v_kind,active_attempted_at=p_now,
   active_x_connection_id=case when v_profile.x_voice_source_kind='publishing_account' then connection_id else null end,
   active_x_deadline_at=case when v_profile.x_voice_source_kind='publishing_account' then clock_timestamp()+interval '90 seconds' else null end where t.workspace_id=p_workspace_id;
 end if;
 if p_manual then
  update public.tone_profiles t set style_regenerated_at=p_now,
   style_overwrite_operation_id=case when p_overwrite then p_operation_id else null end where t.workspace_id=p_workspace_id;
 end if;
 return query select p_operation_id,v_kind,v_number,v_profile.x_voice_account_id,v_profile.x_voice_handle,v_profile.x_voice_source_kind;
end $$;
revoke all on function public.claim_x_voice_tone_attempt(uuid, uuid, timestamptz, boolean, boolean) from public, anon, authenticated;
grant execute on function public.claim_x_voice_tone_attempt(uuid, uuid, timestamptz, boolean, boolean) to service_role;

drop function public.complete_x_voice_tone_attempt(uuid, uuid, text, text, jsonb, timestamptz, jsonb, timestamptz);
create function public.complete_x_voice_tone_attempt(p_workspace_id uuid,p_operation_id uuid,p_outcome text,p_code text,
 p_profile_json jsonb,p_retry_after timestamptz,p_usage_json jsonb,p_completed_at timestamptz,
 p_audience text default null,p_style_vocabulary text default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare v_profile public.tone_profiles%rowtype; connection_id uuid; account_x text; v_overwrite boolean;
begin
 if p_outcome not in ('completed','partial','failed','degraded','canceled') then raise exception 'x_voice_terminal_invalid'; end if;
 if p_code not in ('tone_detected','insufficient_owner_posts','x_query_degraded','invalid_bound_handle','attempt_deadline','model_or_query_failed','attempt_write_failed') then raise exception 'x_voice_terminal_code_invalid'; end if;
 if p_completed_at is null or p_usage_json is null then raise exception 'x_voice_terminal_metadata_required'; end if;
 select a.id,a.meta->>'xUserId' into connection_id,account_x from public.social_accounts a
  where a.workspace_id=p_workspace_id and a.platform='x' and a.disconnected_at is null
   and exists(select 1 from public.tone_profiles t where t.workspace_id=p_workspace_id and t.x_voice_source_kind='publishing_account') for share;
 select * into v_profile from public.tone_profiles t where t.workspace_id=p_workspace_id and t.active_operation_id=p_operation_id for update;
 if not found then return false; end if;
 if v_profile.x_voice_source_kind='publishing_account' and (connection_id is null
  or v_profile.active_x_connection_id is distinct from connection_id or v_profile.x_voice_account_id is distinct from account_x
  or v_profile.source not in ('none','detected') or v_profile.x_voice_opted_out_at is not null
  or v_profile.active_x_deadline_at is null or v_profile.active_x_deadline_at<=clock_timestamp()) then return false; end if;
 if p_outcome='completed' and (p_profile_json is null or jsonb_typeof(p_profile_json)<>'object') then raise exception 'x_voice_profile_required'; end if;
 v_overwrite:=v_profile.style_overwrite_operation_id is not distinct from p_operation_id;
 update public.tone_profiles t set profile_json=case when p_outcome='completed' then p_profile_json else t.profile_json end,
  source=case when p_outcome='completed' then 'detected' else t.source end,
  detected_x_account_id=case when p_outcome='completed' then t.x_voice_account_id else t.detected_x_account_id end,
  detected_x_source_kind=case when p_outcome='completed' then t.x_voice_source_kind else t.detected_x_source_kind end,
  detected_at=case when p_outcome='completed' then p_completed_at else t.detected_at end,
  updated_at=case when p_outcome='completed' then p_completed_at else t.updated_at end,
  audience=case when p_outcome='completed' and p_audience is not null and (not t.audience_edited or v_overwrite) then p_audience else t.audience end,
  audience_edited=case when p_outcome='completed' and p_audience is not null and v_overwrite then false else t.audience_edited end,
  style_vocabulary=case when p_outcome='completed' and p_style_vocabulary is not null and (not t.style_vocabulary_edited or v_overwrite)
   then p_style_vocabulary else t.style_vocabulary end,
  style_vocabulary_edited=case when p_outcome='completed' and p_style_vocabulary is not null and v_overwrite then false else t.style_vocabulary_edited end,
  style_overwrite_operation_id=case when v_overwrite then null else t.style_overwrite_operation_id end,
  initial_retry_after=case when v_profile.active_attempt_kind='initial' and p_outcome<>'completed' then p_retry_after
   when v_profile.active_attempt_kind='initial' then null else t.initial_retry_after end,
  active_operation_id=null,active_attempt_kind=null,active_attempted_at=null,active_x_connection_id=null,active_x_deadline_at=null,
  x_voice_last_terminal=p_outcome,x_voice_last_code=p_code,x_voice_last_usage=p_usage_json
  where t.workspace_id=p_workspace_id and t.active_operation_id=p_operation_id;
 return found;
end $$;
revoke all on function public.complete_x_voice_tone_attempt(uuid, uuid, text, text, jsonb, timestamptz, jsonb, timestamptz, text, text) from public, anon, authenticated;
grant execute on function public.complete_x_voice_tone_attempt(uuid, uuid, text, text, jsonb, timestamptz, jsonb, timestamptz, text, text) to service_role;

create function public.save_style_guide(p_workspace_id uuid,p_audience text,p_style_vocabulary text)
returns table(audience text,style_vocabulary text,audience_edited boolean,style_vocabulary_edited boolean)
language plpgsql security definer set search_path='' as $$
begin
 if p_workspace_id is null or (p_audience is null and p_style_vocabulary is null) then raise exception 'style_guide_edit_required'; end if;
 insert into public.tone_profiles as t (workspace_id,source,profile_json) values (p_workspace_id,'none','{}')
  on conflict (workspace_id) do nothing;
 return query update public.tone_profiles t set
  audience=coalesce(p_audience,t.audience),
  audience_edited=t.audience_edited or p_audience is not null,
  style_vocabulary=coalesce(p_style_vocabulary,t.style_vocabulary),
  style_vocabulary_edited=t.style_vocabulary_edited or p_style_vocabulary is not null
  where t.workspace_id=p_workspace_id
  returning t.audience,t.style_vocabulary,t.audience_edited,t.style_vocabulary_edited;
end $$;
revoke all on function public.save_style_guide(uuid, text, text) from public, anon, authenticated;
grant execute on function public.save_style_guide(uuid, text, text) to service_role;
