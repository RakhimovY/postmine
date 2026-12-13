create table public.feeds_semantic_scores (
  owner_hash text not null check (owner_hash ~ '^[0-9a-f]{64}$'),
  key text not null check (key ~ '^[0-9a-f]{64}$'),
  score double precision not null check (score between -1 and 1),
  expires_at timestamptz not null,
  primary key (owner_hash, key)
);
create index feeds_semantic_scores_expiry on public.feeds_semantic_scores (expires_at, owner_hash, key);
create index feeds_semantic_scores_owner_expiry on public.feeds_semantic_scores (owner_hash, expires_at, key);
alter table public.feeds_semantic_scores enable row level security;
revoke all on public.feeds_semantic_scores from public, anon, authenticated, service_role;
grant select on public.feeds_semantic_scores to service_role;

create function public.feeds_read_semantic_scores(p_owner_hash text, p_keys text[])
returns table (key text, score text)
language plpgsql
security definer
set search_path = ''
set lock_timeout = '100ms'
set statement_timeout = '400ms'
set extra_float_digits = 3
as $$
begin
  if p_owner_hash is null or p_owner_hash !~ '^[0-9a-f]{64}$'
    or p_keys is null or cardinality(p_keys) > 128
    or exists (select 1 from unnest(p_keys) k where k is null or k !~ '^[0-9a-f]{64}$') then
    raise exception 'feeds_semantic_invalid_keys';
  end if;
  return query select s.key, s.score::text from public.feeds_semantic_scores s
    where s.owner_hash = p_owner_hash and s.key = any(p_keys) and s.expires_at > now();
end;
$$;
revoke all on function public.feeds_read_semantic_scores(text, text[]) from public, anon, authenticated;
grant execute on function public.feeds_read_semantic_scores(text, text[]) to service_role;

create function public.feeds_store_semantic_scores(p_owner_hash text, p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = ''
set lock_timeout = '100ms'
set statement_timeout = '400ms'
as $$
declare
  v_keys text[];
  v_count integer;
  v_excess integer;
begin
  if p_owner_hash is null or p_owner_hash !~ '^[0-9a-f]{64}$'
    or p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'feeds_semantic_invalid_rows';
  end if;
  if jsonb_array_length(p_rows) > 128 then
    raise exception 'feeds_semantic_batch_too_large';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rows) r
    where jsonb_typeof(r) <> 'object' or jsonb_typeof(r->'key') is distinct from 'string'
      or r->>'key' is null or r->>'key' !~ '^[0-9a-f]{64}$'
      or jsonb_typeof(r->'score') is distinct from 'number'
      or not ((r->>'score')::double precision between -1 and 1)) then
    raise exception 'feeds_semantic_invalid_rows';
  end if;
  select array_agg(distinct r->>'key'), count(distinct r->>'key')::integer
    into v_keys, v_count from jsonb_array_elements(p_rows) r;
  if v_count = 0 then return; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_owner_hash, 0));
  delete from public.feeds_semantic_scores where owner_hash = p_owner_hash and expires_at <= now();
  insert into public.feeds_semantic_scores (owner_hash, key, score, expires_at)
    select p_owner_hash, r.key, r.score, now() + interval '24 hours'
    from (
      select distinct on (e.value->>'key') e.value->>'key' as key,
        (e.value->>'score')::double precision as score
      from jsonb_array_elements(p_rows) with ordinality e(value, ordinal)
      order by e.value->>'key', e.ordinal desc
    ) r
    on conflict (owner_hash, key) do update set score = excluded.score, expires_at = excluded.expires_at;

  select greatest(count(*) - 10000, 0)::integer into v_excess
    from public.feeds_semantic_scores where owner_hash = p_owner_hash;
  delete from public.feeds_semantic_scores s using (
    select key from public.feeds_semantic_scores
    where owner_hash = p_owner_hash and not (key = any(v_keys))
    order by expires_at, key limit v_excess
  ) old where s.owner_hash = p_owner_hash and s.key = old.key;

  delete from public.feeds_semantic_scores s using (
    select owner_hash, key from public.feeds_semantic_scores
    where expires_at <= now() order by expires_at, owner_hash, key
    limit least(v_count, 128) for update skip locked
  ) expired where s.owner_hash = expired.owner_hash and s.key = expired.key;
end;
$$;
revoke all on function public.feeds_store_semantic_scores(text, jsonb) from public, anon, authenticated;
grant execute on function public.feeds_store_semantic_scores(text, jsonb) to service_role;
