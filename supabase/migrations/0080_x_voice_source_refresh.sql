
alter table public.tone_profiles
  add column x_voice_account_id text,
  add column x_voice_handle text,
  add column x_voice_source_kind text,
  add column x_voice_bound_at timestamptz,
  add column detected_x_account_id text,
  add column detected_x_source_kind text,
  add column detected_at timestamptz,
  add column initial_attempt_count integer not null default 0,
  add column initial_retry_after timestamptz,
  add column refresh_attempt_count integer not null default 0,
  add column refresh_last_attempt_at timestamptz,
  add column active_operation_id uuid,
  add column active_attempt_kind text,
  add column active_attempted_at timestamptz,
  add column x_voice_hint_claimed_at timestamptz,
  add column x_voice_opted_out_at timestamptz,
  add column x_voice_last_terminal text,
  add column x_voice_last_code text,
  add column x_voice_last_usage jsonb not null default '{}',
  add constraint tone_profiles_x_voice_source_kind_check check (
    x_voice_source_kind is null or x_voice_source_kind in ('auth_identity', 'publishing_account')
  ),
  add constraint tone_profiles_detected_x_source_kind_check check (
    detected_x_source_kind is null or detected_x_source_kind in ('auth_identity', 'publishing_account')
  ),
  add constraint tone_profiles_active_attempt_kind_check check (
    active_attempt_kind is null or active_attempt_kind in ('initial', 'refresh')
  ),
  add constraint tone_profiles_x_voice_last_terminal_check check (
    x_voice_last_terminal is null or x_voice_last_terminal in ('completed', 'partial', 'failed', 'degraded', 'canceled')
  ),
  add constraint tone_profiles_initial_attempt_count_check check (initial_attempt_count between 0 and 3),
  add constraint tone_profiles_refresh_attempt_count_check check (refresh_attempt_count >= 0),
  add constraint tone_profiles_x_voice_binding_complete_check check (
    (x_voice_account_id is null and x_voice_handle is null and x_voice_source_kind is null)
    or (x_voice_account_id is not null and x_voice_handle is not null and x_voice_source_kind is not null)
  ),
  add constraint tone_profiles_detected_x_binding_complete_check check (
    (detected_x_account_id is null and detected_x_source_kind is null and detected_at is null)
    or (detected_x_account_id is not null and detected_x_source_kind is not null and detected_at is not null)
  ),
  add constraint tone_profiles_active_operation_complete_check check (
    (active_operation_id is null and active_attempt_kind is null and active_attempted_at is null)
    or (active_operation_id is not null and active_attempt_kind is not null and active_attempted_at is not null)
  );

comment on column public.tone_profiles.x_voice_account_id is
  'Immutable external X account id selected by an explicit Connect X flow. Never inferred from handle.';
comment on column public.tone_profiles.detected_x_account_id is
  'External X account id that actually produced the current detected profile. Null on legacy detected rows.';

create or replace function public.bind_x_voice_source(
  p_workspace_id uuid,
  p_account_id text,
  p_handle text,
  p_source_kind text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_handle text := lower(regexp_replace(trim(p_handle), '^@', ''));
  v_existing public.tone_profiles%rowtype;
  v_changed boolean;
begin
  if p_account_id is null or trim(p_account_id) = '' then raise exception 'x_voice_account_required'; end if;
  if v_handle !~ '^[a-z0-9_]{1,15}$' then raise exception 'x_voice_handle_invalid'; end if;
  if p_source_kind not in ('auth_identity', 'publishing_account') then raise exception 'x_voice_source_kind_invalid'; end if;
  perform 1 from public.workspaces w where w.id = p_workspace_id;
  if not found then return false; end if;

  select * into v_existing from public.tone_profiles t where t.workspace_id = p_workspace_id for update;
  if not found then
    insert into public.tone_profiles (
      workspace_id, source, profile_json, x_voice_account_id, x_voice_handle,
      x_voice_source_kind, x_voice_bound_at, x_voice_opted_out_at
    ) values (
      p_workspace_id, 'none', '{}', trim(p_account_id), v_handle,
      p_source_kind, clock_timestamp(), null
    );
    return true;
  end if;

  v_changed := v_existing.x_voice_account_id is distinct from trim(p_account_id)
    or v_existing.x_voice_source_kind is distinct from p_source_kind
    or v_existing.x_voice_opted_out_at is not null;
  update public.tone_profiles t
     set x_voice_account_id = trim(p_account_id),
         x_voice_handle = v_handle,
         x_voice_source_kind = p_source_kind,
         x_voice_bound_at = clock_timestamp(),
         x_voice_opted_out_at = null,
         initial_attempt_count = case when v_changed then 0 else t.initial_attempt_count end,
         initial_retry_after = case when v_changed then null else t.initial_retry_after end,
         refresh_last_attempt_at = case when v_changed then null else t.refresh_last_attempt_at end,
         active_operation_id = null,
         active_attempt_kind = null,
         active_attempted_at = null
   where t.workspace_id = p_workspace_id;
  return true;
end;
$$;

create or replace function public.claim_x_voice_tone_attempt(
  p_workspace_id uuid,
  p_operation_id uuid,
  p_now timestamptz
) returns table(
  operation_id uuid,
  attempt_kind text,
  attempt_number integer,
  account_id text,
  handle text,
  source_kind text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_profile public.tone_profiles%rowtype;
  v_kind text;
  v_number integer;
  v_current_matches boolean;
begin
  if p_operation_id is null or p_now is null then raise exception 'x_voice_attempt_identity_required'; end if;
  select * into v_profile from public.tone_profiles t where t.workspace_id = p_workspace_id for update;
  if not found
    or v_profile.x_voice_account_id is null
    or v_profile.x_voice_handle is null
    or v_profile.x_voice_source_kind is null
    or v_profile.x_voice_opted_out_at is not null then
    return;
  end if;

  if v_profile.active_operation_id is not null then
    if v_profile.active_attempted_at > p_now - interval '1 minute' then return; end if;
    update public.tone_profiles t
       set active_operation_id = null, active_attempt_kind = null, active_attempted_at = null
     where t.workspace_id = p_workspace_id;
  end if;

  v_current_matches := v_profile.source = 'detected'
    and v_profile.detected_at is not null
    and v_profile.detected_x_account_id = v_profile.x_voice_account_id
    and v_profile.detected_x_source_kind = v_profile.x_voice_source_kind;

  if not v_current_matches then
    if v_profile.initial_attempt_count >= 3
      or (v_profile.initial_retry_after is not null and v_profile.initial_retry_after > p_now) then
      return;
    end if;
    v_kind := 'initial';
    v_number := v_profile.initial_attempt_count + 1;
    update public.tone_profiles t
       set initial_attempt_count = v_number,
           attempted_at = p_now,
           active_operation_id = p_operation_id,
           active_attempt_kind = v_kind,
           active_attempted_at = p_now
     where t.workspace_id = p_workspace_id;
  else
    if v_profile.detected_at > p_now - interval '30 days'
      or (v_profile.refresh_last_attempt_at is not null
          and v_profile.refresh_last_attempt_at > p_now - interval '30 days') then
      return;
    end if;
    v_kind := 'refresh';
    v_number := v_profile.initial_attempt_count + v_profile.refresh_attempt_count + 1;
    update public.tone_profiles t
       set refresh_attempt_count = t.refresh_attempt_count + 1,
           refresh_last_attempt_at = p_now,
           attempted_at = p_now,
           active_operation_id = p_operation_id,
           active_attempt_kind = v_kind,
           active_attempted_at = p_now
     where t.workspace_id = p_workspace_id;
  end if;

  return query select p_operation_id, v_kind, v_number, v_profile.x_voice_account_id,
    v_profile.x_voice_handle, v_profile.x_voice_source_kind;
end;
$$;

create or replace function public.complete_x_voice_tone_attempt(
  p_workspace_id uuid,
  p_operation_id uuid,
  p_outcome text,
  p_code text,
  p_profile_json jsonb,
  p_retry_after timestamptz,
  p_usage_json jsonb,
  p_completed_at timestamptz
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_profile public.tone_profiles%rowtype;
begin
  if p_outcome not in ('completed', 'partial', 'failed', 'degraded', 'canceled') then
    raise exception 'x_voice_terminal_invalid';
  end if;
  if p_code not in (
    'tone_detected', 'insufficient_owner_posts', 'x_query_degraded', 'invalid_bound_handle',
    'attempt_deadline', 'model_or_query_failed', 'attempt_write_failed'
  ) then raise exception 'x_voice_terminal_code_invalid'; end if;
  if p_completed_at is null or p_usage_json is null then raise exception 'x_voice_terminal_metadata_required'; end if;

  select * into v_profile from public.tone_profiles t
   where t.workspace_id = p_workspace_id and t.active_operation_id = p_operation_id
   for update;
  if not found then return false; end if;
  if p_outcome = 'completed' and (p_profile_json is null or jsonb_typeof(p_profile_json) <> 'object') then
    raise exception 'x_voice_profile_required';
  end if;

  update public.tone_profiles t
     set profile_json = case when p_outcome = 'completed' then p_profile_json else t.profile_json end,
         source = case when p_outcome = 'completed' then 'detected' else t.source end,
         detected_x_account_id = case when p_outcome = 'completed' then t.x_voice_account_id else t.detected_x_account_id end,
         detected_x_source_kind = case when p_outcome = 'completed' then t.x_voice_source_kind else t.detected_x_source_kind end,
         detected_at = case when p_outcome = 'completed' then p_completed_at else t.detected_at end,
         updated_at = case when p_outcome = 'completed' then p_completed_at else t.updated_at end,
         initial_retry_after = case
           when v_profile.active_attempt_kind = 'initial' and p_outcome <> 'completed' then p_retry_after
           when v_profile.active_attempt_kind = 'initial' then null
           else t.initial_retry_after
         end,
         active_operation_id = null,
         active_attempt_kind = null,
         active_attempted_at = null,
         x_voice_last_terminal = p_outcome,
         x_voice_last_code = p_code,
         x_voice_last_usage = p_usage_json
   where t.workspace_id = p_workspace_id and t.active_operation_id = p_operation_id;
  return found;
end;
$$;

create or replace function public.claim_x_voice_hint(
  p_workspace_id uuid,
  p_now timestamptz
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_now is null then return false; end if;
  update public.tone_profiles t
     set x_voice_hint_claimed_at = p_now
   where t.workspace_id = p_workspace_id
     and t.source = 'detected'
     and t.x_voice_opted_out_at is null
     and t.detected_x_account_id = t.x_voice_account_id
     and t.detected_x_source_kind = t.x_voice_source_kind
     and (t.x_voice_hint_claimed_at is null or t.x_voice_hint_claimed_at <= p_now - interval '24 hours');
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.opt_out_x_voice_tone(
  p_workspace_id uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_updated integer;
begin
  update public.tone_profiles t
     set profile_json = '{}'::jsonb,
         source = 'none',
         attempted_at = v_now,
         detected_x_account_id = null,
         detected_x_source_kind = null,
         detected_at = null,
         active_operation_id = null,
         active_attempt_kind = null,
         active_attempted_at = null,
         x_voice_opted_out_at = v_now
   where t.workspace_id = p_workspace_id;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke insert, update, delete on table public.tone_profiles from anon, authenticated;

revoke all on function public.bind_x_voice_source(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.bind_x_voice_source(uuid, text, text, text) to service_role;
revoke all on function public.claim_x_voice_tone_attempt(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_x_voice_tone_attempt(uuid, uuid, timestamptz) to service_role;
revoke all on function public.complete_x_voice_tone_attempt(uuid, uuid, text, text, jsonb, timestamptz, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.complete_x_voice_tone_attempt(uuid, uuid, text, text, jsonb, timestamptz, jsonb, timestamptz) to service_role;
revoke all on function public.claim_x_voice_hint(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_x_voice_hint(uuid, timestamptz) to service_role;
revoke all on function public.opt_out_x_voice_tone(uuid) from public, anon, authenticated;
grant execute on function public.opt_out_x_voice_tone(uuid) to service_role;
