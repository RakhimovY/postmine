begin;

create index x_official_read_scope on public.x_official_read_attempts(scope_id);

drop function public.x_official_read_reserve(uuid,text,text,text,text,uuid,uuid,text,numeric,numeric);

create function public.x_official_read_reserve(
  p_attempt_id uuid, p_op text, p_feature text, p_scope_id text, p_x_account_id text,
  p_user_id uuid, p_workspace_id uuid, p_price_ref text, p_hold_usd numeric, p_cap_usd numeric,
  p_account_cap_usd numeric default null, p_run_cap_usd numeric default null
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  t timestamptz;
  identity_key bytea;
  prior public.x_official_read_attempts;
  replies_features constant text[] := array['replies_sync','replies_context','replies_identity',
    'my_replies','own_parents','home_mentions_prewarm'];
  is_replies boolean := p_feature = any(replies_features);
  exposure numeric;
  account_exposure numeric;
begin
  if p_attempt_id is null or p_user_id is null or p_workspace_id is null
    or p_hold_usd is null or p_hold_usd <= 0 or p_hold_usd >= 'Infinity'::numeric
    or p_cap_usd is null or p_cap_usd <= 0 or p_cap_usd >= 'Infinity'::numeric
    or (is_replies and (p_account_cap_usd is null or p_run_cap_usd is null))
    or p_account_cap_usd <= 0 or p_account_cap_usd >= 'Infinity'::numeric
    or p_run_cap_usd <= 0 or p_run_cap_usd >= 'Infinity'::numeric then
    raise exception 'invalid_official_read_reservation';
  end if;
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'official_read_requires_read_committed';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('x_official_read_budget', 0));
  t := clock_timestamp();
  identity_key := sha256(convert_to(jsonb_build_array(p_op, p_feature, p_scope_id, p_x_account_id,
    p_user_id, p_workspace_id, p_price_ref)::text, 'UTF8'));
  select * into prior from public.x_official_read_attempts where attempt_id = p_attempt_id;
  if found then
    if prior.identity_hash <> identity_key or prior.hold_usd <> p_hold_usd then
      raise exception 'official_read_attempt_conflict';
    end if;
    return jsonb_build_object('kind','duplicate','state',prior.state);
  end if;

  if p_run_cap_usd is not null then
    select coalesce(sum(coalesce(actual_usd, hold_usd)), 0) into exposure
      from public.x_official_read_attempts where scope_id = p_scope_id;
    if exposure + p_hold_usd > p_run_cap_usd then
      return jsonb_build_object('kind','pause','reason','run_usd_cap');
    end if;
  end if;

  select coalesce(sum(coalesce(actual_usd, hold_usd)) filter (
           where is_replies and x_account_id = p_x_account_id and feature = any(replies_features)), 0),
         coalesce(sum(coalesce(actual_usd, hold_usd)), 0)
    into account_exposure, exposure
    from public.x_official_read_attempts where day = (t at time zone 'UTC')::date;
  if is_replies and account_exposure + p_hold_usd > p_account_cap_usd then
    return jsonb_build_object('kind','pause','reason','account_usd_cap');
  end if;
  if exposure + p_hold_usd > p_cap_usd then
    return jsonb_build_object('kind','pause','reason','daily_usd_cap');
  end if;
  insert into public.x_official_read_attempts(attempt_id, reserved_at, op, feature, scope_id, x_account_id,
    user_id, workspace_id, identity_hash, hold_usd, price_ref, state)
  values (p_attempt_id, t, p_op, p_feature, p_scope_id, p_x_account_id,
    p_user_id, p_workspace_id, identity_key, p_hold_usd, p_price_ref, 'reserved');
  return jsonb_build_object('kind','reserved','id',p_attempt_id);
end $$;

revoke all on function public.x_official_read_reserve(uuid,text,text,text,text,uuid,uuid,text,numeric,numeric,numeric,numeric)
  from public, anon, authenticated;
grant execute on function public.x_official_read_reserve(uuid,text,text,text,text,uuid,uuid,text,numeric,numeric,numeric,numeric)
  to service_role;

commit;
