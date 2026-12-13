
create table public.spend_events (
  id uuid primary key default gen_random_uuid(),
  occurred_at timestamptz not null default clock_timestamp(),
  day date not null,
  provider text not null check (provider in ('openai','google','twitterapi','official')),
  operation text not null check (btrim(operation) <> ''),
  feature text not null check (btrim(feature) <> ''),
  user_id uuid references auth.users(id) on delete set null,
  workspace_id uuid references public.workspaces(id) on delete set null,
  attributed_user_id uuid,
  outcome text not null check (outcome in ('ok','failed')),
  input_tokens integer check (input_tokens >= 0),
  cached_input_tokens integer check (cached_input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  units numeric check (units is null or units >= 0),
  unit_kind text check (unit_kind in ('credit','post_read','user_read','request','request_with_url')),
  cost_usd numeric check (cost_usd is null or cost_usd >= 0),
  price_ref text
);
create index spend_events_day on public.spend_events(day);

create function private.spend_events_stamp() returns trigger language plpgsql set search_path='' as $$
begin
  new.occurred_at := clock_timestamp();
  new.day := (new.occurred_at at time zone 'UTC')::date;
  new.attributed_user_id := coalesce(new.user_id, (select w.owner_id from public.workspaces w where w.id = new.workspace_id));
  return new;
end $$;
create trigger spend_events_stamp before insert on public.spend_events
  for each row execute function private.spend_events_stamp();

create function private.spend_events_guard() returns trigger language plpgsql set search_path='' as $$
begin
  if new.attributed_user_id is distinct from old.attributed_user_id then raise exception 'spend_attribution_immutable'; end if;
  return new;
end $$;
create trigger spend_events_guard before update on public.spend_events
  for each row execute function private.spend_events_guard();

create table public.spend_daily (
  day date not null,
  user_id uuid,
  provider text not null,
  operation text not null,
  feature text not null,
  calls bigint not null,
  failed_calls bigint not null,
  input_tokens bigint,
  cached_input_tokens bigint,
  output_tokens bigint,
  units numeric,
  cost_usd numeric,
  unpriced_calls bigint not null,
  unique nulls not distinct (day, user_id, provider, operation, feature)
);

create table public.spend_rollup_days (
  day date primary key,
  rolled_at timestamptz not null default clock_timestamp(),
  rows_written integer not null check (rows_written >= 0)
);

alter table public.spend_events enable row level security;
alter table public.spend_daily enable row level security;
alter table public.spend_rollup_days enable row level security;
revoke all on public.spend_events, public.spend_daily, public.spend_rollup_days from public,anon,authenticated;
grant all on public.spend_events, public.spend_daily, public.spend_rollup_days to service_role;
revoke all on function private.spend_events_stamp(), private.spend_events_guard() from public,anon,authenticated;

alter table public.x_api_usage
  add column cost_usd numeric check (cost_usd is null or cost_usd >= 0),
  add column price_ref text,
  add column attributed_user_id uuid;
create index x_api_usage_day_all on public.x_api_usage(day);

create or replace function public.x_api_reserve_usage(
  p_provider text,p_op text,p_feature text,p_workspace_id uuid,p_user_id uuid,p_x_account_id text,
  p_scope_id text,p_attempt integer,p_estimated_credits numeric,p_estimate_basis text,p_basis_ref text,
  p_daily_cap numeric default null,p_account_cap numeric default null,p_run_cap numeric default null,
  p_check_only boolean default false
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare v_day text:=private.x_api_usage_day(); v_sum numeric; v_id uuid;
  v_replies boolean:=p_feature in ('replies_sync','replies_context','replies_identity','my_replies','own_parents','home_mentions_prewarm');
begin
  if p_estimated_credits<0 or p_estimated_credits is null or p_estimated_credits in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)
    or (p_provider='official' and p_estimated_credits<>0)
    or p_attempt is null or p_attempt<1 or p_scope_id is null or btrim(p_scope_id)=''
    then raise exception 'x_api_invalid_reservation'; end if;
  if exists(select 1 from unnest(array[p_daily_cap,p_account_cap,p_run_cap]) c where c is not null
    and (c<=0 or c<>trunc(c) or c in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)))
    then raise exception 'x_api_invalid_cap'; end if;
  if p_provider='twitterapi' and p_estimated_credits>0 then
    if p_run_cap is not null or (v_replies and p_account_cap is not null) then
      perform pg_advisory_xact_lock(hashtextextended('x_api_usage:scope:'||p_scope_id,0));
    end if;
    if v_replies and p_account_cap is not null then
      if p_workspace_id is null or p_user_id is null or p_x_account_id is null then raise exception 'x_api_missing_account'; end if;
      perform pg_advisory_xact_lock(hashtextextended('x_api_usage:account:'||p_workspace_id||':'||p_user_id||':'||p_x_account_id||':'||v_day,0));
    end if;
    perform pg_advisory_xact_lock(hashtextextended('x_api_usage:day:'||v_day,0));
    if p_run_cap is not null then
      select coalesce(sum(estimated_credits),0) into v_sum from public.x_api_usage
        where provider='twitterapi' and scope_id=p_scope_id;
      if v_sum>=p_run_cap then return jsonb_build_object('kind','pause','reason','run_credit_cap'); end if;
    end if;
    if v_replies and p_account_cap is not null then
      select coalesce(sum(estimated_credits),0) into v_sum from public.x_api_usage
        where provider='twitterapi' and workspace_id=p_workspace_id and user_id=p_user_id and x_account_id=p_x_account_id and day=v_day
        and feature in ('replies_sync','replies_context','replies_identity','my_replies','own_parents','home_mentions_prewarm');
      if v_sum>=p_account_cap then return jsonb_build_object('kind','pause','reason','daily_credit_cap'); end if;
    end if;
    if p_daily_cap is not null then
      select coalesce(sum(estimated_credits),0) into v_sum from public.x_api_usage where provider='twitterapi' and day=v_day;
      if v_sum+p_estimated_credits>p_daily_cap then return jsonb_build_object('kind','pause','reason','daily_credit_cap'); end if;
    end if;
  end if;
  if p_check_only then return jsonb_build_object('kind','allow'); end if;
  insert into public.x_api_usage(provider,op,feature,workspace_id,user_id,x_account_id,scope_id,attempt,estimated_credits,estimate_basis,basis_ref,day,attributed_user_id)
    values(p_provider,p_op,p_feature,p_workspace_id,p_user_id,p_x_account_id,p_scope_id,p_attempt,p_estimated_credits,p_estimate_basis,p_basis_ref,v_day,
      coalesce(p_user_id,(select w.owner_id from public.workspaces w where w.id=p_workspace_id)))
    returning id into v_id;
  return jsonb_build_object('kind','reserved','id',v_id);
end $$;

drop function public.x_api_finalize_usage(uuid,text,integer,integer,numeric,text,text);
create function public.x_api_finalize_usage(p_id uuid,p_outcome text,p_http_status integer,p_rows_returned integer,
  p_estimated_credits numeric,p_estimate_basis text,p_basis_ref text,p_cost_usd numeric,p_price_ref text)
returns boolean language plpgsql security invoker set search_path='' as $$
declare v_day date; v_sealed boolean;
begin
  if p_outcome not in ('ok','failed') or p_rows_returned<0 or p_estimated_credits<0
    or p_estimated_credits in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)
    or p_cost_usd<0 or p_cost_usd in ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric)
    then raise exception 'x_api_invalid_finalize'; end if;
  select u.day::date into v_day from public.x_api_usage u where u.id=p_id;
  if not found then return false; end if;
  perform pg_advisory_xact_lock_shared(hashtextextended('spend:day:'||v_day::text,0));
  v_sealed := exists(select 1 from public.spend_rollup_days m where m.day=v_day);
  update public.x_api_usage u set outcome=p_outcome,http_status=p_http_status,rows_returned=p_rows_returned,
    estimated_credits=least(u.estimated_credits,p_estimated_credits),estimate_basis=p_estimate_basis,basis_ref=p_basis_ref,
    cost_usd=case when v_sealed then u.cost_usd
      when p_cost_usd is null then null
      when p_estimated_credits>0 and least(u.estimated_credits,p_estimated_credits)<p_estimated_credits
        then p_cost_usd*least(u.estimated_credits,p_estimated_credits)/p_estimated_credits
      else p_cost_usd end,
    price_ref=case when v_sealed then u.price_ref else p_price_ref end
    where u.id=p_id and u.outcome='reserved';
  return found;
end $$;
revoke all on function public.x_api_finalize_usage(uuid,text,integer,integer,numeric,text,text,numeric,text) from public,anon,authenticated;
grant execute on function public.x_api_finalize_usage(uuid,text,integer,integer,numeric,text,text,numeric,text) to service_role;
revoke all on function public.x_api_reserve_usage(text,text,text,uuid,uuid,text,text,integer,numeric,text,text,numeric,numeric,numeric,boolean) from public,anon,authenticated;
grant execute on function public.x_api_reserve_usage(text,text,text,uuid,uuid,text,text,integer,numeric,text,text,numeric,numeric,numeric,boolean) to service_role;

create function public.spend_rollup_run() returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  v_today date:=(clock_timestamp() at time zone 'UTC')::date;
  v_first date; v_day date; v_rows integer; v_pruned_events bigint;
  v_sealed text[]:='{}';
begin
  select min(s.d) into v_first from (
    select min(e.day) as d from public.spend_events e
    union all select min(u.day::date) from public.x_api_usage u
  ) s;
  if v_first is not null then
    for v_day in select g::date from generate_series(v_first, v_today - 1, interval '1 day') g order by 1 loop
      continue when exists(select 1 from public.spend_rollup_days m where m.day=v_day);
      exit when ((v_day + 1)::timestamp at time zone 'UTC') + interval '15 minutes' > clock_timestamp();
      perform pg_advisory_xact_lock(hashtextextended('spend:day:'||v_day::text,0));
      continue when exists(select 1 from public.spend_rollup_days m where m.day=v_day);
      exit when exists(select 1 from public.x_api_usage u where u.day=v_day::text and u.outcome='reserved'
        and u.created_at > clock_timestamp() - interval '1 hour');
      insert into public.spend_daily(day,user_id,provider,operation,feature,calls,failed_calls,input_tokens,
        cached_input_tokens,output_tokens,units,cost_usd,unpriced_calls)
      select v_day, r.user_id, r.provider, r.operation, r.feature, count(*), count(*) filter (where r.failed),
        sum(r.input_tokens), sum(r.cached_input_tokens), sum(r.output_tokens), sum(r.units), sum(r.cost_usd),
        count(*) filter (where r.cost_usd is null)
      from (
        select e.attributed_user_id as user_id, e.provider, e.operation, e.feature, e.outcome='failed' as failed,
          e.input_tokens::bigint as input_tokens, e.cached_input_tokens::bigint as cached_input_tokens,
          e.output_tokens::bigint as output_tokens, e.units, e.cost_usd
        from public.spend_events e where e.day=v_day
        union all
        select u.attributed_user_id, u.provider, u.op, u.feature, u.outcome='failed',
          null::bigint, null::bigint, null::bigint,
          (case when u.provider='twitterapi' then u.estimated_credits else u.rows_returned::numeric end), u.cost_usd
        from public.x_api_usage u where u.day=v_day::text
      ) r
      group by r.user_id, r.provider, r.operation, r.feature;
      get diagnostics v_rows = row_count;
      insert into public.spend_rollup_days(day,rows_written) values(v_day,v_rows);
      v_sealed := v_sealed || v_day::text;
    end loop;
  end if;

  delete from public.spend_events e where e.day < v_today - 30
    and exists(select 1 from public.spend_rollup_days m where m.day=e.day);
  get diagnostics v_pruned_events = row_count;

  return jsonb_build_object('sealed', to_jsonb(v_sealed), 'prunedEvents', v_pruned_events);
end $$;
revoke all on function public.spend_rollup_run() from public,anon,authenticated;
grant execute on function public.spend_rollup_run() to service_role;
