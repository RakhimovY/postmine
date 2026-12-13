begin;

create table public.x_official_read_attempts (
  attempt_id uuid primary key,
  reserved_at timestamptz not null,
  day date generated always as ((reserved_at at time zone 'UTC')::date) stored,
  op text not null check (op in ('tweets_by_ids','users_by_ids','user_info','user_tweet_timeline','advanced_search')),
  feature text not null check (btrim(feature) <> ''),
  scope_id text not null check (btrim(scope_id) <> ''),
  x_account_id text not null check (btrim(x_account_id) <> ''),
  user_id uuid references auth.users(id) on delete set null,
  workspace_id uuid references public.workspaces(id) on delete set null,
  identity_hash bytea not null,
  hold_usd numeric not null check (hold_usd > 0 and hold_usd < 'Infinity'::numeric),
  price_ref text not null check (btrim(price_ref) <> ''),
  state text not null check (state in ('reserved','settled','ambiguous')),
  actual_usd numeric check (actual_usd >= 0 and actual_usd < 'Infinity'::numeric),
  posts integer check (posts >= 0),
  users integer check (users >= 0),
  settlement_hash bytea,
  settled_at timestamptz,
  check ((state = 'reserved') = (settled_at is null)),
  check (case when state = 'settled' then actual_usd is not null and posts is not null and users is not null
              else actual_usd is null and posts is null and users is null end)
);
create index x_official_read_day on public.x_official_read_attempts(day);
alter table public.x_official_read_attempts enable row level security;
revoke all on public.x_official_read_attempts from public, anon, authenticated, service_role;
grant select, insert, update on public.x_official_read_attempts to service_role;

create function public.x_official_read_reserve(
  p_attempt_id uuid, p_op text, p_feature text, p_scope_id text, p_x_account_id text,
  p_user_id uuid, p_workspace_id uuid, p_price_ref text, p_hold_usd numeric, p_cap_usd numeric
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  t timestamptz;
  identity_key bytea;
  prior public.x_official_read_attempts;
  exposure numeric;
begin
  if p_attempt_id is null or p_user_id is null or p_workspace_id is null
    or p_hold_usd is null or p_hold_usd <= 0 or p_hold_usd >= 'Infinity'::numeric
    or p_cap_usd is null or p_cap_usd <= 0 or p_cap_usd >= 'Infinity'::numeric then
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

  select coalesce(sum(coalesce(actual_usd, hold_usd)), 0) into exposure
    from public.x_official_read_attempts where day = (t at time zone 'UTC')::date;
  if exposure + p_hold_usd > p_cap_usd then
    return jsonb_build_object('kind','pause','reason','daily_usd_cap');
  end if;
  insert into public.x_official_read_attempts(attempt_id, reserved_at, op, feature, scope_id, x_account_id,
    user_id, workspace_id, identity_hash, hold_usd, price_ref, state)
  values (p_attempt_id, t, p_op, p_feature, p_scope_id, p_x_account_id,
    p_user_id, p_workspace_id, identity_key, p_hold_usd, p_price_ref, 'reserved');
  return jsonb_build_object('kind','reserved','id',p_attempt_id);
end $$;

create function public.x_official_read_settle(p_attempt_id uuid, p_usage jsonb)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  r public.x_official_read_attempts;
  actual numeric;
  post_count numeric;
  user_count numeric;
  receipt bytea;
  finish text := 'ambiguous';
begin
  perform pg_advisory_xact_lock(hashtextextended('x_official_read_budget', 0));
  select * into strict r from public.x_official_read_attempts where attempt_id = p_attempt_id for update;

  if jsonb_typeof(p_usage->'actual_usd') = 'number' and jsonb_typeof(p_usage->'posts') = 'number'
    and jsonb_typeof(p_usage->'users') = 'number' and p_usage->>'outcome' in ('ok','failed') then
    actual := (p_usage->>'actual_usd')::numeric;
    post_count := (p_usage->>'posts')::numeric;
    user_count := (p_usage->>'users')::numeric;
    if actual >= 0 and actual < 'Infinity'::numeric
      and post_count between 0 and 2147483647 and post_count = trunc(post_count)
      and user_count between 0 and 2147483647 and user_count = trunc(user_count)
      and p_usage - array['actual_usd','posts','users','outcome'] = '{}'::jsonb then
      finish := 'settled';
    end if;
  end if;

  receipt := sha256(convert_to(case when finish = 'settled' then
    jsonb_build_array(trim_scale(actual), post_count::int, user_count::int, p_usage->>'outcome')::text
    else p_usage::text end, 'UTF8'));
  if r.state <> 'reserved' then
    if r.state <> finish or r.settlement_hash is distinct from receipt then
      raise exception 'official_read_settlement_conflict';
    end if;
    return r.state;
  end if;

  if finish = 'settled' then
    insert into public.spend_events(event_key, provider, operation, feature, user_id, workspace_id,
      outcome, units, unit_kind, cost_usd, price_ref)
    values ('x_official_read:' || p_attempt_id, 'official', r.op, r.feature, r.user_id, r.workspace_id,
      p_usage->>'outcome', 1, 'request', actual, r.price_ref);
  end if;
  update public.x_official_read_attempts set state = finish, settled_at = clock_timestamp(),
    settlement_hash = receipt, actual_usd = case when finish = 'settled' then actual end,
    posts = case when finish = 'settled' then post_count::int end,
    users = case when finish = 'settled' then user_count::int end
    where attempt_id = p_attempt_id;
  return finish;
end $$;

revoke all on function public.x_official_read_reserve(uuid,text,text,text,text,uuid,uuid,text,numeric,numeric),
  public.x_official_read_settle(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.x_official_read_reserve(uuid,text,text,text,text,uuid,uuid,text,numeric,numeric),
  public.x_official_read_settle(uuid,jsonb) to service_role;

commit;
