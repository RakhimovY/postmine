
drop function if exists public.commit_composer_batch_generation(
  uuid, uuid, uuid, uuid, uuid, text, integer, uuid, text, jsonb, timestamptz
);

create or replace function public.fail_composer_batch_slots(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_collection_id uuid,
  p_slot_ids uuid[],
  p_lease_token uuid,
  p_now timestamptz
) returns table(slot_id uuid, outcome text)
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_slot public.composer_batch_slots%rowtype;
  v_completion record;
begin
  if p_lease_token is null or p_now is null then raise exception 'invalid_claim_boundary'; end if;

  perform 1 from public.projects p
    join public.workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  for v_slot in
    select s.* from public.composer_batch_slots s
    where s.collection_id = p_collection_id
      and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
      and (p_slot_ids is null or s.id = any(p_slot_ids))
    order by s.ordinal
    for update
  loop
    slot_id := v_slot.id;
    if v_slot.generation_status <> 'writing'
      or v_slot.generation_lease_token is distinct from p_lease_token
    then
      outcome := 'not_owned'; return next; continue;
    end if;
    select * into v_completion from public.record_composer_batch_completion(
      p_user_id, p_workspace_id, p_project_id, p_collection_id, v_slot.id, 'failed', null
    );
    update public.composer_batch_slots as s
      set generation_lease_token = null, generation_lease_expires_at = null, updated_at = p_now
      where s.id = v_slot.id;
    outcome := v_completion.outcome; return next;
  end loop;
  return;
end;
$$;
revoke all on function public.fail_composer_batch_slots(uuid, uuid, uuid, uuid, uuid[], uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.fail_composer_batch_slots(uuid, uuid, uuid, uuid, uuid[], uuid, timestamptz)
  to service_role;

create or replace function private.record_composer_batch_provider_calls(
  p_user_id uuid,
  p_request_id text,
  p_attempt integer,
  p_calls jsonb,
  p_contributes boolean
) returns void
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_call jsonb;
begin
  if p_calls is null or jsonb_array_length(p_calls) = 0 then return; end if;
  for v_call in select value from jsonb_array_elements(p_calls) loop
    perform public.ai_record_provider_call(
      p_user_id,
      p_request_id,
      p_attempt,
      v_call->>'callId',
      v_call->>'provider',
      v_call->>'model',
      v_call->>'usageKind',
      case when v_call->'rawAuthoritativeUsage' = 'null'::jsonb then null
        else v_call->'rawAuthoritativeUsage' end,
      nullif(v_call->>'providerUnits', '')::bigint,
      nullif(v_call->>'rateId', '')::uuid,
      p_contributes and coalesce((v_call->>'contribution')::boolean, false),
      case
        when v_call->>'outcome' = 'failed' then 'failed'
        when p_contributes then v_call->>'outcome'
        else 'rejected'
      end
    );
  end loop;
end;
$$;
revoke all on function private.record_composer_batch_provider_calls(uuid, text, integer, jsonb, boolean)
  from public, anon, authenticated;

