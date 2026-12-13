
alter table public.tone_profiles
  add column audience_rev bigint not null default 0,
  add column audience_writer uuid,
  add column audience_seq bigint not null default 0,
  add column audience_writer_since_rev bigint not null default 0,
  add column style_vocabulary_rev bigint not null default 0,
  add column style_vocabulary_writer uuid,
  add column style_vocabulary_seq bigint not null default 0,
  add column style_vocabulary_writer_since_rev bigint not null default 0,
  add column style_claim_audience_rev bigint not null default 0,
  add column style_claim_style_vocabulary_rev bigint not null default 0;

create function private.tone_style_claim_snapshot() returns trigger
language plpgsql set search_path='' as $$
begin
 if new.active_operation_id is not null and new.active_operation_id is distinct from old.active_operation_id then
  new.style_claim_audience_rev:=new.audience_rev;
  new.style_claim_style_vocabulary_rev:=new.style_vocabulary_rev;
 end if;
 return new;
end $$;
revoke all on function private.tone_style_claim_snapshot() from public, anon, authenticated;
create trigger tone_profiles_style_claim_snapshot before update of active_operation_id on public.tone_profiles
  for each row execute function private.tone_style_claim_snapshot();

create or replace function public.complete_x_voice_tone_attempt(p_workspace_id uuid,p_operation_id uuid,p_outcome text,p_code text,
 p_profile_json jsonb,p_retry_after timestamptz,p_usage_json jsonb,p_completed_at timestamptz,
 p_audience text default null,p_style_vocabulary text default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare v_profile public.tone_profiles%rowtype; connection_id uuid; account_x text; v_overwrite boolean; v_audience boolean; v_style boolean;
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
 v_audience:=p_outcome='completed' and p_audience is not null and v_profile.audience_rev=v_profile.style_claim_audience_rev
  and (not v_profile.audience_edited or v_overwrite);
 v_style:=p_outcome='completed' and p_style_vocabulary is not null and v_profile.style_vocabulary_rev=v_profile.style_claim_style_vocabulary_rev
  and (not v_profile.style_vocabulary_edited or v_overwrite);
 update public.tone_profiles t set profile_json=case when p_outcome='completed' then p_profile_json else t.profile_json end,
  source=case when p_outcome='completed' then 'detected' else t.source end,
  detected_x_account_id=case when p_outcome='completed' then t.x_voice_account_id else t.detected_x_account_id end,
  detected_x_source_kind=case when p_outcome='completed' then t.x_voice_source_kind else t.detected_x_source_kind end,
  detected_at=case when p_outcome='completed' then p_completed_at else t.detected_at end,
  updated_at=case when p_outcome='completed' then p_completed_at else t.updated_at end,
  audience=case when v_audience then p_audience else t.audience end,
  audience_edited=case when v_audience then false else t.audience_edited end,
  audience_writer=case when v_audience then null else t.audience_writer end,
  audience_seq=case when v_audience then 0 else t.audience_seq end,
  audience_writer_since_rev=case when v_audience then t.audience_rev else t.audience_writer_since_rev end,
  audience_rev=case when v_audience then t.audience_rev+1 else t.audience_rev end,
  style_vocabulary=case when v_style then p_style_vocabulary else t.style_vocabulary end,
  style_vocabulary_edited=case when v_style then false else t.style_vocabulary_edited end,
  style_vocabulary_writer=case when v_style then null else t.style_vocabulary_writer end,
  style_vocabulary_seq=case when v_style then 0 else t.style_vocabulary_seq end,
  style_vocabulary_writer_since_rev=case when v_style then t.style_vocabulary_rev else t.style_vocabulary_writer_since_rev end,
  style_vocabulary_rev=case when v_style then t.style_vocabulary_rev+1 else t.style_vocabulary_rev end,
  style_overwrite_operation_id=case when v_overwrite then null else t.style_overwrite_operation_id end,
  initial_retry_after=case when v_profile.active_attempt_kind='initial' and p_outcome<>'completed' then p_retry_after
   when v_profile.active_attempt_kind='initial' then null else t.initial_retry_after end,
  active_operation_id=null,active_attempt_kind=null,active_attempted_at=null,active_x_connection_id=null,active_x_deadline_at=null,
  x_voice_last_terminal=p_outcome,x_voice_last_code=p_code,x_voice_last_usage=p_usage_json
  where t.workspace_id=p_workspace_id and t.active_operation_id=p_operation_id;
 return found;
end $$;

drop function public.save_style_guide(uuid, text, text);
create function public.save_style_guide(p_workspace_id uuid,p_edits jsonb,p_writer uuid,p_seq bigint)
returns table(field text,value text,rev bigint,edited boolean,accepted boolean)
language plpgsql security definer set search_path='' as $$
declare v_row public.tone_profiles%rowtype; v_key text; v_edit jsonb; v_value text; v_base bigint; v_ok boolean;
begin
 if p_workspace_id is null or p_writer is null or p_seq is null or p_seq<=0 then raise exception 'style_guide_edit_required'; end if;
 if jsonb_typeof(p_edits)<>'object' or not (p_edits ?| array['audience','styleVocabulary'])
  or exists(select 1 from jsonb_object_keys(p_edits) k where k not in ('audience','styleVocabulary')) then raise exception 'style_guide_edit_required'; end if;
 insert into public.tone_profiles as t (workspace_id,source,profile_json) values (p_workspace_id,'none','{}')
  on conflict (workspace_id) do nothing;
 select * into v_row from public.tone_profiles t where t.workspace_id=p_workspace_id for update;
 for v_key in select k from jsonb_object_keys(p_edits) k order by k loop
  v_edit:=p_edits->v_key;
  v_value:=v_edit->>'value'; v_base:=(v_edit->>'baseRev')::bigint;
  if v_value is null or v_base is null or v_base<0 then raise exception 'style_guide_edit_required'; end if;
  if v_key='audience' then
   if char_length(v_value)>600 then raise exception 'style_guide_too_long'; end if;
   v_ok:=case when v_row.audience_writer is not distinct from p_writer
    then p_seq>v_row.audience_seq and v_base>=v_row.audience_writer_since_rev
    else v_base=v_row.audience_rev end;
   if v_ok then
    update public.tone_profiles t set audience=v_value,audience_edited=true,audience_rev=t.audience_rev+1,audience_seq=p_seq,
     audience_writer_since_rev=case when t.audience_writer is not distinct from p_writer then t.audience_writer_since_rev else t.audience_rev end,
     audience_writer=p_writer
     where t.workspace_id=p_workspace_id returning * into v_row;
   end if;
   field:='audience'; value:=v_row.audience; rev:=v_row.audience_rev; edited:=v_row.audience_edited; accepted:=v_ok;
  else
   if char_length(v_value)>1000 then raise exception 'style_guide_too_long'; end if;
   v_ok:=case when v_row.style_vocabulary_writer is not distinct from p_writer
    then p_seq>v_row.style_vocabulary_seq and v_base>=v_row.style_vocabulary_writer_since_rev
    else v_base=v_row.style_vocabulary_rev end;
   if v_ok then
    update public.tone_profiles t set style_vocabulary=v_value,style_vocabulary_edited=true,style_vocabulary_rev=t.style_vocabulary_rev+1,style_vocabulary_seq=p_seq,
     style_vocabulary_writer_since_rev=case when t.style_vocabulary_writer is not distinct from p_writer then t.style_vocabulary_writer_since_rev else t.style_vocabulary_rev end,
     style_vocabulary_writer=p_writer
     where t.workspace_id=p_workspace_id returning * into v_row;
   end if;
   field:='styleVocabulary'; value:=v_row.style_vocabulary; rev:=v_row.style_vocabulary_rev; edited:=v_row.style_vocabulary_edited; accepted:=v_ok;
  end if;
  return next;
 end loop;
end $$;
revoke all on function public.save_style_guide(uuid, jsonb, uuid, bigint) from public, anon, authenticated;
grant execute on function public.save_style_guide(uuid, jsonb, uuid, bigint) to service_role;
