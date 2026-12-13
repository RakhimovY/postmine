begin;

revoke all on public.social_accounts from public, anon, authenticated;
grant select on public.social_accounts to anon, authenticated;

create table private.x_api_deleted_credits (
  day date primary key,
  total numeric not null
);
alter table private.x_api_deleted_credits enable row level security;
revoke all on private.x_api_deleted_credits from public, anon, authenticated, service_role;
grant select on private.x_api_deleted_credits to service_role;

create function private.x_api_count_deleted_credits() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into private.x_api_deleted_credits as credits (day, total)
    select day::date, sum(estimated_credits) from deleted_usage
    where provider='twitterapi' and estimated_credits>0
    group by day::date order by day::date
  on conflict (day) do update set total=credits.total+excluded.total;
  return null;
end $$;
revoke all on function private.x_api_count_deleted_credits() from public, anon, authenticated, service_role;
create trigger x_api_count_deleted_credits after delete on public.x_api_usage
  referencing old table as deleted_usage
  for each statement execute function private.x_api_count_deleted_credits();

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
      select coalesce(sum(estimated_credits),0)
           + coalesce((select total from private.x_api_deleted_credits where day=v_day::date),0)
        into v_sum from public.x_api_usage where provider='twitterapi' and day=v_day;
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

commit;
