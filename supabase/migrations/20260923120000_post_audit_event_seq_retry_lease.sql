
create or replace function public.post_audit_append_event(
  p_run_id uuid, p_type text, p_payload jsonb, p_schema_version int default 1
) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  next_seq bigint;
begin
  perform 1 from public.post_audit_runs where id = p_run_id for no key update;
  if not found then
    raise exception 'post_audit_append_event: run % not found', p_run_id;
  end if;

  select coalesce(max(seq), 0) + 1 into next_seq
    from public.post_audit_run_events
    where run_id = p_run_id;

  insert into public.post_audit_run_events (run_id, seq, schema_version, type, payload)
  values (p_run_id, next_seq, p_schema_version, p_type, coalesce(p_payload, '{}'::jsonb));

  return next_seq;
end $$;

revoke all on function public.post_audit_append_event(uuid, text, jsonb, int) from public, anon, authenticated;
grant execute on function public.post_audit_append_event(uuid, text, jsonb, int) to service_role;

drop function if exists public.post_audit_checkpoint_post(uuid, bigint, text, text, text, jsonb, bigint, bigint);

create or replace function public.post_audit_checkpoint_post(
  p_run_id uuid, p_fence bigint, p_post_id text, p_result_version text,
  p_status text, p_outcome jsonb, p_tokens_reserved bigint, p_tokens_used bigint,
  p_lease_seconds int default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record;
  already boolean;
begin
  if p_status not in ('done', 'failed') then
    return jsonb_build_object('ok', false, 'reason', 'bad_status');
  end if;

  select * into r from public.post_audit_runs where id = p_run_id for update;
  if not found or r.fence_token is distinct from p_fence or r.status not in ('queued', 'running') then
    return jsonb_build_object('ok', false, 'reason', 'stale_fence');
  end if;

  select true into already
    from public.post_audit_run_posts
    where run_id = p_run_id and post_id = p_post_id and result_version = p_result_version
      and status <> 'pending';
  if already is not null then
    return jsonb_build_object('ok', true, 'reason', 'already');
  end if;

  insert into public.post_audit_run_posts (run_id, post_id, result_version, status, outcome)
  values (p_run_id, p_post_id, p_result_version, p_status, p_outcome)
  on conflict (run_id, post_id, result_version) do update
    set status = excluded.status, outcome = excluded.outcome, updated_at = now()
    where public.post_audit_run_posts.status = 'pending';

  update public.post_audit_runs set
    posts_done = posts_done + (case when p_status = 'done' then 1 else 0 end),
    spent_input_tokens = spent_input_tokens + p_tokens_used
      + (case when p_status = 'failed' then p_tokens_reserved else 0 end),
    reserved_input_tokens = greatest(reserved_input_tokens - p_tokens_reserved, 0),
    lease_expires_at = case
      when p_lease_seconds is null then lease_expires_at
      else greatest(coalesce(lease_expires_at, now()), now() + make_interval(secs => p_lease_seconds))
    end,
    updated_at = now()
  where id = p_run_id;

  return jsonb_build_object('ok', true, 'reason', 'written');
end $$;

revoke all on function public.post_audit_checkpoint_post(uuid, bigint, text, text, text, jsonb, bigint, bigint, int) from public, anon, authenticated;
grant execute on function public.post_audit_checkpoint_post(uuid, bigint, text, text, text, jsonb, bigint, bigint, int) to service_role;

create or replace function public.post_audit_requeue_run(
  p_run_id uuid, p_token_cap bigint, p_per_post_reservation bigint
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record;
  affordable bigint;
  moved int := 0;
  next_stage text;
begin
  select * into r from public.post_audit_runs where id = p_run_id for update;
  if not found or r.status not in ('failed', 'partial') then
    return null;
  end if;

  affordable := greatest(
    floor((p_token_cap - r.spent_input_tokens - r.reserved_input_tokens)::numeric
      / greatest(p_per_post_reservation, 1))::bigint,
    0);
  with retry as (
    select run_id, post_id, result_version
      from public.post_audit_run_posts
      where run_id = p_run_id and status = 'failed'
      order by created_at, post_id
      limit affordable
      for update
  )
  update public.post_audit_run_posts p
    set status = 'pending', outcome = null, updated_at = now()
    from retry
    where p.run_id = retry.run_id and p.post_id = retry.post_id
      and p.result_version = retry.result_version;
  get diagnostics moved = row_count;
  next_stage := case when moved > 0 then 'evaluating' else r.stage end;

  update public.post_audit_runs set
    status = 'queued',
    stage = next_stage,
    stop_cause = null,
    lease_owner = null,
    lease_expires_at = null,
    updated_at = now()
  where id = p_run_id
  returning * into r;

  return to_jsonb(r) || jsonb_build_object('requeued_posts', moved);
end $$;

revoke all on function public.post_audit_requeue_run(uuid, bigint, bigint) from public, anon, authenticated;
grant execute on function public.post_audit_requeue_run(uuid, bigint, bigint) to service_role;
