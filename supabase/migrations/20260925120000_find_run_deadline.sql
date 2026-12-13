
create or replace function private.find_run_deadline()
returns interval
language sql
immutable
set search_path = ''
as $$
  select interval '120 seconds';
$$;

revoke all on function private.find_run_deadline() from public, anon, authenticated;

create or replace function public.complete_opportunity_find_run(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_run_id uuid,
  p_attempt integer,
  p_operation_id uuid,
  p_source_outcomes jsonb,
  p_entitlement_tier text,
  p_entitlement_period_id uuid,
  p_entitlement_period_ends_at timestamptz,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.opportunity_find_runs%rowtype;
  v_state public.opportunity_find_state%rowtype;
  v_source text;
  v_status text;
  v_item_ids jsonb;
  v_successes integer := 0;
  v_failures integer := 0;
  v_kept integer := 0;
  v_expected integer;
  v_valid integer;
  v_outcome text;
  v_batch jsonb;
  v_refresh jsonb;
  v_cost_ok boolean;
begin
  perform private.assert_opportunity_find_scope(p_user_id, p_workspace_id, p_project_id);
  perform private.assert_find_entitlement(
    p_user_id,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    p_now,
    false
  );
  if not private.valid_opportunity_find_outcomes(p_source_outcomes) then
    raise exception 'opportunity_find_invalid_source_outcomes';
  end if;
  if p_attempt is null or p_attempt <= 0 or p_now is null then
    raise exception 'opportunity_find_attempt_required';
  end if;

  select * into v_run
    from public.opportunity_find_runs r
   where r.id = p_run_id
     and r.user_id = p_user_id
     and r.workspace_id = p_workspace_id
     and r.project_id = p_project_id
   for update;
  if not found then raise exception 'opportunity_find_run_not_found'; end if;
  if v_run.status <> 'active' then
    return jsonb_build_object('outcome', 'replay', 'runId', v_run.id, 'result', jsonb_build_object(
      'outcome', v_run.status,
      'sourceOutcomes', v_run.source_outcomes,
      'activeBatch', v_run.active_batch
    ));
  end if;
  if v_run.attempt <> p_attempt or v_run.operation_id is distinct from p_operation_id then
    return jsonb_build_object('outcome', 'stale', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  perform 1
    from public.refresh_operations o
   where o.user_id = p_user_id
     and o.surface = 'find'
     and o.idempotency_key = v_run.idempotency_key
     and o.status = 'active'
     and (v_run.kind = 'initial' or o.id = v_run.operation_id)
   for update;
  if not found then
    return jsonb_build_object('outcome', 'stale', 'runId', v_run.id, 'attempt', v_run.attempt);
  end if;

  perform 1 from public.workspaces where id = p_workspace_id for key share;
  perform 1 from public.projects where id = p_project_id for key share;
  perform 1 from auth.users where id = p_user_id for key share;
  perform 1 from public.billing_account where owner_id = p_user_id for key share;
  perform 1
    from public.ai_credit_requests r
   where r.account_id = p_user_id
     and r.period_id = p_entitlement_period_id
     and r.request_id = 'find:' || p_run_id::text || ':' || p_attempt::text
   for update;
  perform 1
    from public.ai_provider_attempts a
    join public.ai_credit_requests r on r.id = a.request_record_id
   where r.account_id = p_user_id
     and r.period_id = p_entitlement_period_id
     and r.request_id = 'find:' || p_run_id::text || ':' || p_attempt::text
   for update of a;
  perform 1
    from public.refresh_baskets b
   where b.user_id = p_user_id
     and b.surface = 'find'
   for update;
  perform 1 from public.opportunity_find_state s where s.project_id = p_project_id for update;
  perform 1 from public.opportunity_active_items a where a.project_id = p_project_id for update;
  perform 1
    from public.agents_feed f
   where f.workspace_id = p_workspace_id
     and f.project_id = p_project_id
     and f.type = 'opportunity'
     and (
       f.id in (select a.item_id from public.opportunity_active_items a where a.project_id = p_project_id)
       or f.id::text in (
         select item.value
           from jsonb_each(p_source_outcomes) outcome(source, entry),
                jsonb_array_elements_text(
                  case when jsonb_typeof(entry -> 'itemIds') = 'array' then entry -> 'itemIds' else '[]'::jsonb end
                ) item(value)
       )
     )
   order by f.id
   for update of f;
  if clock_timestamp() > v_run.claimed_at + private.find_run_deadline() then
    p_source_outcomes := private.find_failed_source_outcomes();
  end if;

  foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
    v_status := p_source_outcomes -> v_source ->> 'status';
    if v_status = 'success' then v_successes := v_successes + 1; end if;
    if v_status = 'failed' then v_failures := v_failures + 1; end if;
  end loop;
  if v_successes = 0 and v_failures > 0 then
    v_outcome := 'full_failure';
  elsif v_failures > 0 then
    v_outcome := 'partial_success';
  else
    v_outcome := 'success';
  end if;

  v_cost_ok := private.finish_find_cost_request(
    p_user_id,
    p_entitlement_period_id,
    p_run_id,
    p_attempt,
    v_outcome <> 'full_failure',
    p_now
  );
  if not v_cost_ok then
    v_outcome := 'full_failure';
    p_source_outcomes := private.find_failed_source_outcomes();
  end if;

  if v_outcome <> 'full_failure' then
    foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
      if p_source_outcomes -> v_source ->> 'status' = 'success' then
        v_kept := v_kept + jsonb_array_length(p_source_outcomes -> v_source -> 'itemIds');
      end if;
    end loop;
  end if;

  select * into strict v_state
    from public.opportunity_find_state s
   where s.project_id = p_project_id
   for update;

  if v_kept > 0 then
    foreach v_source in array array['x', 'reddit', 'hn', 'threads'] loop
      if p_source_outcomes -> v_source ->> 'status' <> 'success' then continue; end if;
      v_item_ids := p_source_outcomes -> v_source -> 'itemIds';
      v_expected := jsonb_array_length(v_item_ids);
      select count(*) into v_valid
        from public.agents_feed f
       where f.workspace_id = p_workspace_id
         and f.project_id = p_project_id
         and f.type = 'opportunity'
         and f.platform = v_source
         and f.id in (select value::uuid from jsonb_array_elements_text(v_item_ids) item(value));
      if v_valid <> v_expected then raise exception 'opportunity_find_item_scope_invalid'; end if;

      update public.agents_feed f
         set status = 'dismissed'
       where f.workspace_id = p_workspace_id
         and f.project_id = p_project_id
         and f.type = 'opportunity'
         and f.platform = v_source
         and f.id in (
           select a.item_id from public.opportunity_active_items a
            where a.project_id = p_project_id and a.source = v_source
         )
         and not (f.id = any(array(select value::uuid from jsonb_array_elements_text(v_item_ids) item(value))));
      delete from public.opportunity_active_items a
       where a.project_id = p_project_id and a.source = v_source;
      insert into public.opportunity_active_items (
        workspace_id, project_id, source, item_id, position, installed_run_id, installed_at
      )
      select p_workspace_id,
             p_project_id,
             v_source,
             item.value::uuid,
             item.ordinality - 1,
             p_run_id,
             p_now
        from jsonb_array_elements_text(v_item_ids) with ordinality item(value, ordinality);
      update public.agents_feed f
         set status = 'current'
       where f.id in (select value::uuid from jsonb_array_elements_text(v_item_ids) item(value));
    end loop;
    update public.opportunity_find_state s
       set current_run_id = p_run_id,
           batch_version = s.batch_version + 1,
           updated_at = p_now
     where s.project_id = p_project_id;
  end if;

  v_batch := private.opportunity_active_batch(p_project_id);
  update public.opportunity_find_runs r
     set status = v_outcome,
         source_outcomes = p_source_outcomes,
         active_batch = v_batch,
         completed_at = p_now
   where r.id = p_run_id;

  v_refresh := private.complete_find_refresh_operation(
    p_user_id,
    v_run.idempotency_key,
    jsonb_build_object(
      'outcome', v_outcome,
      'runId', p_run_id,
      'sourceOutcomes', p_source_outcomes,
      'activeBatch', v_batch
    ),
    v_kept > 0,
    p_entitlement_tier,
    p_entitlement_period_id,
    p_entitlement_period_ends_at,
    p_now
  );

  return jsonb_build_object(
    'outcome', 'committed',
    'runId', p_run_id,
    'result', jsonb_build_object(
      'outcome', v_outcome,
      'sourceOutcomes', p_source_outcomes,
      'activeBatch', v_batch
    ),
    'refresh', v_refresh
  );
end;
$$;
