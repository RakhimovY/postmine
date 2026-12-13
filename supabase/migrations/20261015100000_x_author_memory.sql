
create table public.x_author_memory (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (x_user_id ~ '^[0-9]+$'),
  memory text not null default '' check (char_length(memory) <= 4000),
  merged_through timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (workspace_id, x_user_id)
);

alter table public.x_author_memory enable row level security;
revoke all on public.x_author_memory from anon, authenticated;
grant select on public.x_author_memory to authenticated;
create policy x_author_memory_owner_select on public.x_author_memory for select to authenticated
  using (exists (select 1 from public.workspaces w where w.id = workspace_id and w.owner_id = auth.uid()));
grant select, insert, update, delete on public.x_author_memory to service_role;

create or replace function public.x_analytics_purge_scope(p_workspace uuid, p_x text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_retire timestamptz;
  v_rows bigint := 0;
  v_n bigint;
begin
  perform 1 from public.workspaces where id = p_workspace for update;
  if not found then return jsonb_build_object('purged', false, 'reason', 'no_workspace'); end if;
  v_now := clock_timestamp();
  select max(e.at) into v_retire
    from public.x_analytics_disconnects d
    join public.x_account_connection_events e on e.social_account_id = d.social_account_id and e.kind = 'retire'
    where d.workspace_id = p_workspace and d.x_user_id = p_x;
  if v_retire is null then return jsonb_build_object('purged', false, 'reason', 'no_marker'); end if;
  if v_retire >= v_now - interval '90 days' then
    return jsonb_build_object('purged', false, 'reason', 'not_due');
  end if;
  if exists (select 1 from public.x_account_connection_events e
      where e.workspace_id = p_workspace and e.x_user_id = p_x and e.kind = 'connect' and e.at > v_retire) then
    return jsonb_build_object('purged', false, 'reason', 'reconnected');
  end if;
  if exists (select 1 from public.social_accounts s
      where s.workspace_id = p_workspace and s.platform = 'x' and s.disconnected_at is null and s.meta->>'xUserId' = p_x) then
    return jsonb_build_object('purged', false, 'reason', 'connected');
  end if;

  delete from public.x_post_metric_snapshots where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_own_posts where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_author_memory where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_profile_snapshots where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_follower_previews where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_own_post_corpus where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_collection_coverage where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_api_usage where workspace_id = p_workspace and x_account_id = p_x and feature like 'x_analytics_%';
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_account_daily_csv_versions where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_account_daily_csv where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_csv_imports where workspace_id = p_workspace and x_user_id = p_x;
  get diagnostics v_n = row_count; v_rows := v_rows + v_n;
  delete from public.x_analytics_disconnects where workspace_id = p_workspace and x_user_id = p_x;
  return jsonb_build_object('purged', true, 'rows', v_rows);
end $$;
