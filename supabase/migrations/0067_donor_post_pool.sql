
create table public.donor_post_pool (
  x_post_id text primary key check (x_post_id ~ '^[0-9]{1,30}$'),
  direction text not null check (direction in (
    'build_in_public', 'audience_pains', 'expertise',
    'product', 'cases_results', 'trends_opinions'
  )),
  rank integer not null check (rank > 0),
  metrics_snapshot jsonb not null check (
    jsonb_typeof(metrics_snapshot) = 'object'
    and metrics_snapshot ? 'captured_at'
    and metrics_snapshot - array[
      'captured_at', 'like_count', 'retweet_count', 'reply_count',
      'quote_count', 'impression_count'
    ] = '{}'::jsonb
    and jsonb_typeof(metrics_snapshot->'captured_at') = 'string'
    and metrics_snapshot->>'captured_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'
    and (metrics_snapshot->>'captured_at')::timestamptz is not null
    and (not metrics_snapshot ? 'like_count' or (jsonb_typeof(metrics_snapshot->'like_count') = 'number' and (metrics_snapshot->>'like_count')::numeric >= 0 and trunc((metrics_snapshot->>'like_count')::numeric) = (metrics_snapshot->>'like_count')::numeric))
    and (not metrics_snapshot ? 'retweet_count' or (jsonb_typeof(metrics_snapshot->'retweet_count') = 'number' and (metrics_snapshot->>'retweet_count')::numeric >= 0 and trunc((metrics_snapshot->>'retweet_count')::numeric) = (metrics_snapshot->>'retweet_count')::numeric))
    and (not metrics_snapshot ? 'reply_count' or (jsonb_typeof(metrics_snapshot->'reply_count') = 'number' and (metrics_snapshot->>'reply_count')::numeric >= 0 and trunc((metrics_snapshot->>'reply_count')::numeric) = (metrics_snapshot->>'reply_count')::numeric))
    and (not metrics_snapshot ? 'quote_count' or (jsonb_typeof(metrics_snapshot->'quote_count') = 'number' and (metrics_snapshot->>'quote_count')::numeric >= 0 and trunc((metrics_snapshot->>'quote_count')::numeric) = (metrics_snapshot->>'quote_count')::numeric))
    and (not metrics_snapshot ? 'impression_count' or (jsonb_typeof(metrics_snapshot->'impression_count') = 'number' and (metrics_snapshot->>'impression_count')::numeric >= 0 and trunc((metrics_snapshot->>'impression_count')::numeric) = (metrics_snapshot->>'impression_count')::numeric))
  )
);

alter table public.donor_post_pool enable row level security;
revoke all on public.donor_post_pool from public, anon, authenticated;
grant all on public.donor_post_pool to service_role;

create or replace function public.delete_donor_post_by_x_id(p_x_post_id text)
returns table(attachment_refs_deleted bigint, pool_rows_deleted bigint)
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_x_post_id is null or p_x_post_id !~ '^[0-9]{1,30}$' then
    raise exception 'invalid_x_post_id';
  end if;

  delete from public.composer_turn_attachments
  where kind = 'donor_post' and ref = p_x_post_id;
  get diagnostics attachment_refs_deleted = row_count;

  delete from public.donor_post_pool where x_post_id = p_x_post_id;
  get diagnostics pool_rows_deleted = row_count;

  return next;
end;
$$;

revoke all on function public.delete_donor_post_by_x_id(text) from public, anon, authenticated;
grant execute on function public.delete_donor_post_by_x_id(text) to service_role;
