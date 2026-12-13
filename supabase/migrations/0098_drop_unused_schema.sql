begin;

drop table if exists public.api_keys cascade;
drop type if exists public.api_key_scope;

grant usage on schema private to service_role;
grant execute on function private.valid_composer_source_card(jsonb) to service_role;
grant execute on function private.valid_composer_reply_target(jsonb) to service_role;
grant execute on function private.valid_composer_source_snapshot(jsonb, text, text) to service_role;

insert into public.ai_budget_action_envelopes (
  policy_id,
  action,
  stage,
  mandatory,
  max_units
)
select guest_v2.id, envelope.action, envelope.stage, envelope.mandatory, envelope.max_units
  from public.ai_budget_policies guest_v2
  join public.ai_budget_policies guest_v1 on guest_v1.version = 'guest-v1'
  join public.ai_budget_action_envelopes envelope on envelope.policy_id = guest_v1.id
 where guest_v2.version = 'guest-v2'
on conflict (policy_id, action, stage) do nothing;

insert into public.ai_budget_rates (
  policy_id,
  provider,
  model,
  usage_kind,
  rate_nano_usd_per_million
)
select guest_v2.id, rate.provider, rate.model, rate.usage_kind, rate.rate_nano_usd_per_million
  from public.ai_budget_policies guest_v2
  join public.ai_budget_policies guest_v1 on guest_v1.version = 'guest-v1'
  join public.ai_budget_rates rate on rate.policy_id = guest_v1.id
 where guest_v2.version = 'guest-v2'
on conflict (policy_id, provider, model, usage_kind) do nothing;

alter table public.posts
  drop column if exists direction,
  drop column if exists angle,
  drop column if exists source_thread;

alter table public.agents_feed
  drop column if exists content_hash,
  drop column if exists angle,
  drop column if exists posted_url,
  drop column if exists translations,
  drop column if exists next_at,
  drop column if exists slot_index,
  drop column if exists direction,
  drop column if exists draft_revision,
  drop column if exists manually_published_at,
  drop column if exists publication_identity_id;


create or replace function public.history_conversation_page(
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
      'kind', x.kind,
      'ref', x.ref,
      'ordinal', x.ordinal,
      'sourceSnapshot', x.source_snapshot,
      'available', case
        when x.kind = 'fact' then exists(select 1 from project_facts f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.status = 'active')
        when x.kind = 'own_draft' then (
          exists(select 1 from legacy_ready_post_history h where h.id::text = x.ref and h.project_id = p_project_id and h.workspace_id = p_workspace_id)
          or exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'post')
        )
        when x.kind = 'opportunity' then x.source_snapshot is not null or exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id and f.type = 'opportunity')
        when x.kind = 'donor_post' then x.source_snapshot is not null or exists(select 1 from donor_post_pool donor where donor.x_post_id = x.ref)
        else false
      end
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
commit;
