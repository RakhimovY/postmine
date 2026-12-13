begin;

create or replace function public.claim_project_github_refresh(
  p_source_id uuid,
  p_user_id uuid,
  p_selection_version uuid,
  p_trigger text,
  p_now timestamptz default clock_timestamp()
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  source_row public.project_github_sources%rowtype;
  run_row public.project_github_refresh_runs%rowtype;
  due_epoch_value bigint;
begin
  select * into source_row from public.project_github_sources
    where id = p_source_id for update;
  if source_row.id is null or source_row.status <> 'active'
    or source_row.selected_user_id <> p_user_id
    or source_row.connector_user_id <> p_user_id
    or source_row.selection_version <> p_selection_version
  then return jsonb_build_object('outcome', 'failed', 'code', 'stale_fence'); end if;
  if p_trigger not in ('selection', 'due') then
    return jsonb_build_object('outcome', 'failed', 'code', 'invalid_trigger');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || source_row.workspace_id::text, 622));
  if p_trigger = 'due' then
    if source_row.next_probe_at > p_now then
      return jsonb_build_object('outcome', 'no_change', 'code', 'not_due');
    end if;
    due_epoch_value := floor(extract(epoch from p_now) / 86400)::bigint;
  end if;
  if (select count(*) from public.project_github_refresh_runs r
      where r.user_id = p_user_id and r.workspace_id = source_row.workspace_id
        and r.started_at > p_now - interval '1 hour') >= 6
  then
    update public.project_github_sources set refresh_state = 'stale', refresh_code = 'rate_limited',
      next_probe_at = p_now + interval '24 hours', updated_at = clock_timestamp()
      where id = source_row.id and selection_version = p_selection_version;
    return jsonb_build_object('outcome', 'degraded', 'code', 'rate_limited');
  end if;
  if p_trigger = 'selection' and (select count(*) from public.project_github_refresh_runs r
      where r.user_id = p_user_id and r.workspace_id = source_row.workspace_id
        and r.trigger = 'selection' and r.provider_started
        and r.started_at > p_now - interval '24 hours') >= 3
  then
    update public.project_github_sources set refresh_state = 'stale', refresh_code = 'budget_limited',
      next_probe_at = p_now + interval '24 hours', updated_at = clock_timestamp()
      where id = source_row.id and selection_version = p_selection_version;
    return jsonb_build_object('outcome', 'degraded', 'code', 'budget_limited');
  end if;

  insert into public.project_github_refresh_runs (
    source_id, project_id, workspace_id, user_id, selection_version, trigger, due_epoch
  ) values (
    source_row.id, source_row.project_id, source_row.workspace_id, p_user_id,
    p_selection_version, p_trigger, due_epoch_value
  ) returning * into run_row;
  return jsonb_build_object(
    'outcome', 'claimed', 'code', 'ok', 'run_id', run_row.id, 'fence', run_row.fence,
    'detail_consent', source_row.detail_consent_selection_version = source_row.selection_version,
    'visibility', source_row.visibility
  );
exception when unique_violation then
  return jsonb_build_object('outcome', 'no_change', 'code', 'duplicate_run');
when others then
  return jsonb_build_object('outcome', 'failed', 'code', 'storage_error');
end $$;

commit;
