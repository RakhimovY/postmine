
create unique index if not exists project_chat_turns_tenant_identity
  on public.project_chat_turns(id, project_id, workspace_id, user_id);

create table if not exists public.composer_turn_attachments (
  id uuid primary key default gen_random_uuid(),
  turn_id uuid not null,
  project_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null,
  kind text not null check (kind in ('donor_post', 'fact', 'own_draft')),
  ref text not null,
  constraint composer_turn_attachments_ref_shape check (
    (kind = 'donor_post' and ref ~ '^[0-9]{1,30}$')
    or (kind in ('fact', 'own_draft') and ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  ),
  ordinal smallint not null check (ordinal between 0 and 19),
  created_at timestamptz not null default now(),
  constraint composer_turn_attachments_turn_fk
    foreign key (turn_id, project_id, workspace_id, user_id)
    references public.project_chat_turns(id, project_id, workspace_id, user_id) on delete cascade,
  constraint composer_turn_attachments_ordinal_unique unique (turn_id, ordinal),
  constraint composer_turn_attachments_ref_unique unique (turn_id, kind, ref)
);

alter table public.composer_turn_attachments drop constraint if exists composer_turn_attachments_ref_shape;
alter table public.composer_turn_attachments add constraint composer_turn_attachments_ref_shape check (
  (kind = 'donor_post' and ref ~ '^[0-9]{1,30}$')
  or (kind in ('fact', 'own_draft') and ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
);

create index if not exists composer_turn_attachments_conversation_read
  on public.composer_turn_attachments(project_id, workspace_id, turn_id, ordinal);
alter table public.composer_turn_attachments enable row level security;
revoke all on public.composer_turn_attachments from public, anon, authenticated;

drop function if exists public.claim_composer_chat_turn(uuid, uuid, uuid, uuid, uuid, text, text, text, boolean, integer, integer, integer, timestamptz);
create or replace function public.claim_composer_chat_turn(
  p_user_id uuid,
  p_project_id uuid,
  p_workspace_id uuid,
  p_conversation_id uuid,
  p_content text,
  p_source_text text,
  p_attachments jsonb,
  p_idempotency_key text,
  p_is_anonymous boolean,
  p_lifetime_limit integer,
  p_daily_limit integer,
  p_monthly_limit integer,
  p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_daily integer;
  v_monthly integer;
  v_lifetime integer;
  v_turn_id uuid;
  v_attachment jsonb;
  v_ordinal integer;
begin
  if btrim(p_idempotency_key) = '' or length(p_idempotency_key) > 128 then raise exception 'invalid_idempotency_key'; end if;
  if jsonb_typeof(p_attachments) <> 'array' or jsonb_array_length(p_attachments) > 20 then raise exception 'invalid_attachments'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_attachments) attachment
    group by attachment->>'kind', attachment->>'ref'
    having count(*) > 1
  ) then raise exception 'invalid_attachment'; end if;
  if not exists (
    select 1 from projects p join workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id
  ) then raise exception 'project_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  if exists (select 1 from project_chat_turns where user_id = p_user_id and idempotency_key = p_idempotency_key and role = 'user') then
    return jsonb_build_object('outcome', 'duplicate', 'attachments', '[]'::jsonb);
  end if;
  if p_is_anonymous then
    select count(*) into v_lifetime from project_chat_turns where user_id = p_user_id and role = 'user';
    if p_lifetime_limit is null or v_lifetime >= p_lifetime_limit then return jsonb_build_object('outcome', 'guest_lifetime', 'attachments', '[]'::jsonb); end if;
  else
    select count(*) filter (where created_at >= date_trunc('day', p_now at time zone 'utc') at time zone 'utc'),
      count(*) filter (where created_at >= date_trunc('month', p_now at time zone 'utc') at time zone 'utc')
    into v_daily, v_monthly from project_chat_turns where user_id = p_user_id and role = 'user';
    if p_daily_limit is null or v_daily >= p_daily_limit then return jsonb_build_object('outcome', 'daily', 'attachments', '[]'::jsonb); end if;
    if p_monthly_limit is null or v_monthly >= p_monthly_limit then return jsonb_build_object('outcome', 'monthly', 'attachments', '[]'::jsonb); end if;
  end if;

  insert into project_chat_turns (project_id, workspace_id, user_id, conversation_id, pinned_card_id, role, content, source_text, idempotency_key)
  values (p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'user', p_content, p_source_text, p_idempotency_key)
  returning id into v_turn_id;

  for v_attachment, v_ordinal in select value, (ordinality - 1)::integer from jsonb_array_elements(p_attachments) with ordinality loop
    if jsonb_typeof(v_attachment) <> 'object'
      or (select count(*) from jsonb_object_keys(v_attachment)) <> 2
      or v_attachment->>'kind' not in ('donor_post', 'fact', 'own_draft')
      or (v_attachment->>'kind' = 'donor_post' and coalesce(v_attachment->>'ref', '') !~ '^[0-9]{1,30}$')
      or (v_attachment->>'kind' in ('fact', 'own_draft') and coalesce(v_attachment->>'ref', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
      then raise exception 'invalid_attachment'; end if;
    if v_attachment->>'kind' = 'fact' and not exists (
      select 1 from project_facts f where f.id::text = v_attachment->>'ref'
        and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.status = 'active'
    ) then raise exception 'attachment_not_found'; end if;
    if v_attachment->>'kind' = 'own_draft' and not exists (
      select 1 from agents_feed f where f.id::text = v_attachment->>'ref'
        and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'post'
    ) then raise exception 'attachment_not_found'; end if;
    insert into composer_turn_attachments(turn_id, project_id, workspace_id, user_id, kind, ref, ordinal)
    values (v_turn_id, p_project_id, p_workspace_id, p_user_id, v_attachment->>'kind', v_attachment->>'ref', v_ordinal);
  end loop;
  return jsonb_build_object('outcome', 'allowed', 'attachments', p_attachments);
end $$;

revoke all on function public.claim_composer_chat_turn(uuid, uuid, uuid, uuid, text, text, jsonb, text, boolean, integer, integer, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_composer_chat_turn(uuid, uuid, uuid, uuid, text, text, jsonb, text, boolean, integer, integer, integer, timestamptz) to service_role;

drop function if exists public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer);
create function public.history_conversation_page(
  p_workspace_id uuid, p_project_id uuid, p_cursor_latest_at timestamptz default null,
  p_cursor_conversation_id uuid default null, p_limit integer default 20
) returns table(conversation_id uuid, latest_at timestamptz, latest_turn_id uuid, role text, content text, pinned_card_id uuid, attachments jsonb)
language sql stable security invoker set search_path = public as $$
  with ranked as (
    select t.id, t.conversation_id, t.role, t.content, t.created_at,
      row_number() over (partition by t.conversation_id order by t.created_at desc, t.id desc) latest_rank,
      first_value(t.pinned_card_id) over (partition by t.conversation_id order by (t.pinned_card_id is not null) desc, t.created_at desc, t.id desc) latest_pinned_card_id
    from project_chat_turns t where t.workspace_id = p_workspace_id and t.project_id = p_project_id and t.role in ('user', 'assistant')
  ), conversations as (
    select r.conversation_id, r.created_at latest_at, r.id latest_turn_id, r.role, r.content, r.latest_pinned_card_id pinned_card_id
    from ranked r where r.latest_rank = 1
  )
  select c.conversation_id, c.latest_at, c.latest_turn_id, c.role, c.content, c.pinned_card_id,
    coalesce(a.attachments, '[]'::jsonb)
  from conversations c
  left join lateral (
    select jsonb_agg(jsonb_build_object(
      'kind', x.kind, 'ref', x.ref, 'ordinal', x.ordinal,
      'available', case when x.kind = 'fact' then exists(select 1 from project_facts f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.status = 'active')
        when x.kind = 'own_draft' then exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id)
        else null end
    ) order by x.ordinal) attachments
    from composer_turn_attachments x join project_chat_turns ut on ut.id = x.turn_id
    where ut.conversation_id = c.conversation_id and ut.project_id = p_project_id and ut.workspace_id = p_workspace_id
      and ut.role = 'user' and ut.id = (select t2.id from project_chat_turns t2 join composer_turn_attachments x2 on x2.turn_id = t2.id
        where t2.conversation_id = c.conversation_id and t2.project_id = p_project_id and t2.workspace_id = p_workspace_id
        order by t2.created_at desc, t2.id desc limit 1)
  ) a on true
  where p_cursor_latest_at is null or (c.latest_at, c.conversation_id) < (p_cursor_latest_at, p_cursor_conversation_id)
  order by c.latest_at desc, c.conversation_id desc limit least(greatest(p_limit, 1), 50) + 1;
$$;
revoke all on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer) from public, anon, authenticated;
grant execute on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer) to service_role;
