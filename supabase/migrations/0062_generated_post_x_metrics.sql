
create table public.generated_post_x_metrics (
  target_id uuid primary key references public.post_targets(id) on delete cascade,
  feed_item_id uuid not null references public.agents_feed(id) on delete cascade,
  project_id uuid not null,
  workspace_id uuid not null,
  account_id uuid not null references public.social_accounts(id) on delete cascade,
  remote_post_id text not null,
  reply_count bigint,
  reply_count_observed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint generated_post_x_metrics_project_fk
    foreign key (project_id, workspace_id) references public.projects(id, workspace_id) on delete cascade,
  constraint generated_post_x_metrics_feed_item_uniq unique (feed_item_id),
  constraint generated_post_x_metrics_reply_count_check check (reply_count >= 0),
  constraint generated_post_x_metrics_observation_pair_check check (
    (reply_count is null and reply_count_observed_at is null)
    or (reply_count is not null and reply_count_observed_at is not null)
  )
);

alter table public.generated_post_x_metrics enable row level security;
revoke all on table public.generated_post_x_metrics from public, anon, authenticated;
grant select, insert, update, delete on table public.generated_post_x_metrics to service_role;

create or replace function public.sync_generated_post_x_reply_count(
  p_project_id uuid,
  p_feed_item_id uuid,
  p_target_id uuid,
  p_account_ref text,
  p_remote_post_id text,
  p_reply_count bigint,
  p_observed_at timestamptz
) returns table(reply_count bigint, reply_count_observed_at timestamptz, changed boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_workspace_id uuid;
  v_account_id uuid;
  v_existing public.generated_post_x_metrics%rowtype;
  v_before_count bigint;
  v_before_observed_at timestamptz;
begin
  if p_account_ref is null or btrim(p_account_ref) = ''
    or p_remote_post_id is null or btrim(p_remote_post_id) = '' then
    raise exception 'generated_post_x_metrics_identity_invalid';
  end if;
  if (p_reply_count is null) <> (p_observed_at is null) or p_reply_count < 0 then
    raise exception 'generated_post_x_metrics_observation_invalid';
  end if;

  select f.workspace_id into v_workspace_id
  from public.agents_feed f
  where f.id = p_feed_item_id
    and f.project_id = p_project_id
    and f.type = 'post'
    and f.platform = 'x'
    and f.status = 'posted';
  if v_workspace_id is null then
    raise exception 'generated_post_x_metrics_feed_not_owned';
  end if;

  select t.account_id into v_account_id
  from public.post_targets t
  join public.posts p on p.id = t.post_id and p.workspace_id = v_workspace_id
  join public.social_accounts a on a.id = t.account_id
    and a.workspace_id = v_workspace_id
    and a.platform = 'x'
    and a.account_ref = p_account_ref
  where t.id = p_target_id
    and t.platform = 'x'
    and t.status = 'published'
    and t.remote_post_id = p_remote_post_id;
  if v_account_id is null then
    raise exception 'generated_post_x_metrics_publication_not_owned';
  end if;

  if not exists (
    select 1
    from public.agents_feed f
    join public.post_targets t on t.id = p_target_id
    where f.id = p_feed_item_id
      and f.posted_url is not null
      and f.posted_url <> ''
      and f.posted_url = t.permalink
  ) then
    raise exception 'generated_post_x_metrics_publication_not_linked';
  end if;

  select * into v_existing from public.generated_post_x_metrics m where m.target_id = p_target_id for update;
  if found and (
    v_existing.feed_item_id <> p_feed_item_id
    or v_existing.project_id <> p_project_id
    or v_existing.workspace_id <> v_workspace_id
    or v_existing.account_id <> v_account_id
    or v_existing.remote_post_id <> p_remote_post_id
  ) then
    raise exception 'generated_post_x_metrics_identity_conflict';
  end if;
  v_before_count := v_existing.reply_count;
  v_before_observed_at := v_existing.reply_count_observed_at;

  insert into public.generated_post_x_metrics as m (
    target_id, feed_item_id, project_id, workspace_id, account_id, remote_post_id,
    reply_count, reply_count_observed_at
  ) values (
    p_target_id, p_feed_item_id, p_project_id, v_workspace_id, v_account_id, p_remote_post_id,
    p_reply_count, p_observed_at
  )
  on conflict (target_id) do update set
    reply_count = case
      when excluded.reply_count_observed_at is null then m.reply_count
      when m.reply_count_observed_at is null then excluded.reply_count
      when excluded.reply_count_observed_at > m.reply_count_observed_at then excluded.reply_count
      when excluded.reply_count_observed_at = m.reply_count_observed_at then greatest(m.reply_count, excluded.reply_count)
      else m.reply_count
    end,
    reply_count_observed_at = case
      when excluded.reply_count_observed_at is null then m.reply_count_observed_at
      when m.reply_count_observed_at is null or excluded.reply_count_observed_at > m.reply_count_observed_at
        then excluded.reply_count_observed_at
      else m.reply_count_observed_at
    end,
    updated_at = case
      when m.reply_count_observed_at is null and excluded.reply_count_observed_at is not null then clock_timestamp()
      when excluded.reply_count_observed_at > m.reply_count_observed_at then clock_timestamp()
      when excluded.reply_count_observed_at = m.reply_count_observed_at and excluded.reply_count > m.reply_count then clock_timestamp()
      else m.updated_at
    end
  returning m.reply_count, m.reply_count_observed_at,
    (m.reply_count is distinct from v_before_count or m.reply_count_observed_at is distinct from v_before_observed_at)
  into reply_count, reply_count_observed_at, changed;
  return next;
end;
$$;

revoke all on function public.sync_generated_post_x_reply_count(uuid, uuid, uuid, text, text, bigint, timestamptz)
  from public, anon, authenticated;
grant execute on function public.sync_generated_post_x_reply_count(uuid, uuid, uuid, text, text, bigint, timestamptz)
  to service_role;
