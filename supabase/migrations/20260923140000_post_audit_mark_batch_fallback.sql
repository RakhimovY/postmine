create or replace function public.post_audit_mark_batch_fallback(
  p_run_id uuid, p_fence bigint, p_posts jsonb, p_tokens bigint, p_lease_seconds int
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record;
  marked int := 0;
begin
  select * into r from public.post_audit_runs where id = p_run_id for update;
  if not found or r.fence_token is distinct from p_fence or r.status not in ('queued', 'running') then
    return jsonb_build_object('ok', false, 'reason', 'stale_fence');
  end if;

  update public.post_audit_run_posts p
    set outcome = coalesce(p.outcome, '{}'::jsonb) || jsonb_build_object('batchFallback', item->'fallback'),
        updated_at = now()
    from jsonb_array_elements(p_posts) as item
    where p.run_id = p_run_id
      and p.post_id = item->>'post_id'
      and p.result_version = item->>'result_version'
      and p.status = 'pending';
  get diagnostics marked = row_count;

  update public.post_audit_runs set
    spent_input_tokens = spent_input_tokens + p_tokens,
    reserved_input_tokens = greatest(reserved_input_tokens - p_tokens, 0),
    lease_expires_at = greatest(coalesce(lease_expires_at, now()), now() + make_interval(secs => p_lease_seconds)),
    updated_at = now()
  where id = p_run_id;

  return jsonb_build_object('ok', true, 'marked', marked);
end $$;

revoke all on function public.post_audit_mark_batch_fallback(uuid, bigint, jsonb, bigint, int) from public, anon, authenticated;
grant execute on function public.post_audit_mark_batch_fallback(uuid, bigint, jsonb, bigint, int) to service_role;
