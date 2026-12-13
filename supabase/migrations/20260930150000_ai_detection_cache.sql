
create table public.ai_detection_results (
  fingerprint text primary key check (fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null check (status in ('pending', 'scored')),
  generation bigint not null check (generation > 0),
  holder_account_id uuid,
  lease_expires_at timestamptz,
  score numeric(3, 1) check (score between 0 and 10),
  reasons jsonb not null default '[]'::jsonb check (jsonb_typeof(reasons) = 'array'),
  scored_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  check (
    (status = 'pending' and holder_account_id is not null and lease_expires_at is not null
      and score is null and scored_at is null and expires_at is null)
    or (status = 'scored' and holder_account_id is null and lease_expires_at is null
      and score is not null and scored_at is not null and expires_at is not null)
  )
);

comment on table public.ai_detection_results is
  'composer AI detection cache (ai-tells-v1): score + canonical reason spans per text fingerprint, 30 days, no text. Service-role only.';

alter table public.ai_detection_results enable row level security;
revoke all on public.ai_detection_results from public, anon, authenticated;
revoke all on public.ai_detection_results from service_role;
grant select on public.ai_detection_results to service_role;

create or replace function private.ai_detection_owns_part(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_draft_id uuid,
  p_part_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.posts p
      join public.workspace_members wm on wm.workspace_id = p.workspace_id and wm.user_id = p_user_id
     where p.id = p_draft_id
       and p.author_id = p_user_id
       and p.workspace_id = p_workspace_id
       and p.project_id = p_project_id
       and p.composer_parts is not null
       and exists (
         select 1 from jsonb_array_elements(p.composer_parts) part
          where part->>'id' = p_part_id::text
       )
  )
$$;

revoke all on function private.ai_detection_owns_part(uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;

create or replace function public.ai_detection_acquire(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_draft_id uuid,
  p_part_id uuid,
  p_fingerprint text,
  p_lease_expires_at timestamptz,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_row ai_detection_results%rowtype;
begin
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'ai_detection_invalid_fingerprint';
  end if;
  if p_now is null or p_lease_expires_at is null or p_lease_expires_at <= p_now then
    raise exception 'ai_detection_invalid_lease';
  end if;
  if not private.ai_detection_owns_part(p_user_id, p_workspace_id, p_project_id, p_draft_id, p_part_id) then
    raise exception 'ai_detection_not_found';
  end if;

  insert into ai_detection_results as r (
    fingerprint, status, generation, holder_account_id, lease_expires_at, created_at, updated_at
  ) values (
    p_fingerprint, 'pending', 1, p_user_id, p_lease_expires_at, p_now, p_now
  )
  on conflict (fingerprint) do update
     set status = 'pending',
         generation = r.generation + 1,
         holder_account_id = excluded.holder_account_id,
         lease_expires_at = excluded.lease_expires_at,
         score = null,
         reasons = '[]'::jsonb,
         scored_at = null,
         expires_at = null,
         updated_at = p_now
   where (r.status = 'pending' and r.lease_expires_at <= p_now)
      or (r.status = 'scored' and r.expires_at <= p_now)
  returning * into v_row;
  if found then
    return jsonb_build_object('state', 'acquired', 'generation', v_row.generation);
  end if;

  select * into v_row from ai_detection_results where fingerprint = p_fingerprint;
  if found and v_row.status = 'scored' then
    return jsonb_build_object('state', 'hit', 'score', v_row.score, 'reasons', v_row.reasons);
  end if;
  return jsonb_build_object('state', 'busy');
end
$$;

create or replace function public.ai_detection_commit(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_draft_id uuid,
  p_part_id uuid,
  p_fingerprint text,
  p_generation bigint,
  p_score numeric,
  p_reasons jsonb,
  p_expires_at timestamptz,
  p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_row ai_detection_results%rowtype;
begin
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'ai_detection_invalid_fingerprint';
  end if;
  if p_generation is null or p_generation <= 0 then raise exception 'ai_detection_invalid_generation'; end if;
  if p_score is null or p_score < 0 or p_score > 10 or p_score <> round(p_score, 1) then
    raise exception 'ai_detection_invalid_score';
  end if;
  if p_reasons is null or jsonb_typeof(p_reasons) <> 'array' or jsonb_array_length(p_reasons) > 3
     or exists (
       select 1 from jsonb_array_elements(p_reasons) reason
        where jsonb_typeof(reason) <> 'object'
           or jsonb_typeof(reason->'text') <> 'string'
           or jsonb_typeof(reason->'start') <> 'number'
           or jsonb_typeof(reason->'end') <> 'number'
           or (reason->>'start')::numeric < 0
           or (reason->>'end')::numeric <= (reason->>'start')::numeric
     ) then
    raise exception 'ai_detection_invalid_reasons';
  end if;
  if p_now is null or p_expires_at is null or p_expires_at <= p_now then
    raise exception 'ai_detection_invalid_expiry';
  end if;
  if not private.ai_detection_owns_part(p_user_id, p_workspace_id, p_project_id, p_draft_id, p_part_id) then
    raise exception 'ai_detection_not_found';
  end if;

  select * into v_row from ai_detection_results where fingerprint = p_fingerprint for update;
  if not found
     or v_row.status <> 'pending'
     or v_row.generation <> p_generation
     or v_row.holder_account_id <> p_user_id then
    raise exception 'ai_detection_fence_rejected';
  end if;

  update ai_detection_results
     set status = 'scored',
         holder_account_id = null,
         lease_expires_at = null,
         score = p_score,
         reasons = p_reasons,
         scored_at = p_now,
         expires_at = p_expires_at,
         updated_at = p_now
   where fingerprint = p_fingerprint;

  return jsonb_build_object('state', 'committed', 'generation', p_generation);
end
$$;

create or replace function public.ai_detection_release(
  p_user_id uuid,
  p_fingerprint text,
  p_generation bigint,
  p_now timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_now is null then raise exception 'ai_detection_invalid_time'; end if;
  update ai_detection_results
     set lease_expires_at = p_now,
         updated_at = p_now
   where fingerprint = p_fingerprint
     and status = 'pending'
     and generation = p_generation
     and holder_account_id = p_user_id
     and lease_expires_at > p_now;
  return found;
end
$$;

revoke all on function public.ai_detection_acquire(uuid, uuid, uuid, uuid, uuid, text, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_detection_acquire(uuid, uuid, uuid, uuid, uuid, text, timestamptz, timestamptz)
  to service_role;
revoke all on function public.ai_detection_commit(uuid, uuid, uuid, uuid, uuid, text, bigint, numeric, jsonb, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_detection_commit(uuid, uuid, uuid, uuid, uuid, text, bigint, numeric, jsonb, timestamptz, timestamptz)
  to service_role;
revoke all on function public.ai_detection_release(uuid, text, bigint, timestamptz)
  from public, anon, authenticated;
grant execute on function public.ai_detection_release(uuid, text, bigint, timestamptz)
  to service_role;
