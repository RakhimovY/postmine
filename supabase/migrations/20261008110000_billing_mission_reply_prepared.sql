begin;

create table public.feeds_reply_parents (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  x_account_id text not null check (x_account_id ~ '^[0-9]{1,20}$'),
  post_id text not null check (post_id ~ '^[0-9]{1,20}$'),
  author_id text not null check (author_id ~ '^[0-9]{1,20}$'),
  primary key (workspace_id, user_id, x_account_id, post_id)
);
alter table public.feeds_reply_parents enable row level security;
revoke all on public.feeds_reply_parents from public, anon, authenticated, service_role;
grant select, insert on public.feeds_reply_parents to service_role;

create function private.onboarding_foreign_reply_parent(p_owner uuid, p_workspace uuid, p_x_account text, p_parent text)
returns text language sql stable set search_path = '' as $$
  select min(parent.author_id) from (
    select post.author_id from public.replies_posts post
      where post.workspace_id = p_workspace and post.user_id = p_owner
        and post.x_account_id = p_x_account and post.x_post_id = p_parent and post.availability = 'available'
    union all
    select post.author_id from public.feeds_reply_parents post
      where post.workspace_id = p_workspace and post.user_id = p_owner
        and post.x_account_id = p_x_account and post.post_id = p_parent
  ) parent
  where exists (select 1 from public.workspaces workspace join public.social_accounts account
    on account.workspace_id = workspace.id and account.platform = 'x' and account.disconnected_at is null
      and account.meta->>'xUserId' = p_x_account
    join auth.users owner on owner.id = workspace.owner_id and owner.is_anonymous = false
    where workspace.id = p_workspace and workspace.owner_id = p_owner)
  having count(distinct parent.author_id) = 1 and min(parent.author_id) ~ '^[0-9]{1,20}$'
    and min(parent.author_id) <> p_x_account and p_parent ~ '^[0-9]{1,20}$';
$$;

create function private.onboarding_capture_saved_reply(p_owner uuid, p_workspace uuid, p_x_account text,
  p_parent text, p_text text, p_source_ref text, p_revision text)
returns uuid language plpgsql set search_path = '' as $$
declare parent_author text; event_id uuid;
begin
  if private.onboarding_mission_nonempty(p_text) is distinct from true then return null; end if;
  parent_author := private.onboarding_foreign_reply_parent(p_owner, p_workspace, p_x_account, p_parent);
  if parent_author is null then return null; end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (p_owner, 'prepare_first_reply', 'prepared_reply_manual', p_source_ref, p_revision, clock_timestamp(),
      jsonb_build_object('text', p_text, 'proofKind', 'saved_foreign_reply', 'parentPostId', p_parent,
        'parentAuthorId', parent_author, 'xAccountId', p_x_account, 'workspaceId', p_workspace))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
  select id into event_id from private.onboarding_mission_events where account_id = p_owner
    and mission_id = 'prepare_first_reply' and source_ref = p_source_ref and proof_revision = p_revision;
  return event_id;
end $$;

create function public.onboarding_capture_reply_prepared(p_owner uuid, p_workspace uuid, p_x_account text,
  p_parent text, p_text text, p_action_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare event_id uuid; source private.onboarding_mission_events;
begin
  if p_action_id is null then return null; end if;
  event_id := private.onboarding_capture_saved_reply(p_owner, p_workspace, p_x_account, p_parent, p_text,
    'reply-prepared:' || p_action_id, 'saved_reply_v1');
  if event_id is null then return null; end if;
  select * into source from private.onboarding_mission_events where id = event_id;
  return jsonb_build_object('eventId', source.id,
    'actionTime', to_char(source.action_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
end $$;

create function public.onboarding_capture_reply_delivery(p_owner uuid, p_request_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare request public.ai_credit_requests; source private.onboarding_mission_events;
begin
  select * into request from public.ai_credit_requests where account_id = p_owner and request_id = p_request_id;
  if request.id is null or request.funding_kind is distinct from 'user_metered'
    or request.status is distinct from 'finalized' or request.resource is distinct from 'ai'
    or request.quote->>'actionId' is distinct from 'reply_generate' or request.finalized_at is null
    or private.onboarding_mission_nonempty(request.reply_text) is distinct from true
    or not exists (select 1 from public.ai_accounting_evidence result where result.account_id = p_owner
      and result.ref = request.result_ref and result.kind = 'result' and result.facts->>'kind' = 'ai_result'
      and result.facts->>'requestRecordId' = request.id::text and result.facts->>'text' = request.reply_text)
  then return null; end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (p_owner, 'prepare_first_reply', 'prepared_reply_ai', request.request_id, request.result_ref, request.finalized_at,
      jsonb_build_object('text', request.reply_text, 'requestRecordId', request.id))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
  select * into source from private.onboarding_mission_events where account_id = p_owner
    and mission_id = 'prepare_first_reply' and source_ref = request.request_id and proof_revision = request.result_ref;
  return jsonb_build_object('eventId', source.id,
    'actionTime', to_char(source.action_time at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
end $$;

create function private.onboarding_composer_reply_saved() returns trigger
language plpgsql security definer set search_path = '' as $$
declare event_id uuid;
begin
  if (auth.role() is not null and auth.role() <> 'service_role')
    or new.input_revision <> old.input_revision + 1
    or new.input_state->>'draft' is not distinct from old.input_state->>'draft'
    or new.input_state->'replySource' is distinct from old.input_state->'replySource'
    or new.input_state #>> '{replySource,kind}' is distinct from 'reply_conversation'
    or new.input_state #>> '{replySource,targetKind}' = 'own_post'
    or not exists (select 1 from public.projects project where project.id = new.project_id and project.workspace_id = new.workspace_id)
  then return new; end if;
  event_id := private.onboarding_capture_saved_reply(new.user_id, new.workspace_id,
    new.input_state #>> '{replySource,xAccountId}', new.input_state #>> '{replySource,targetPostId}',
    new.input_state->>'draft', 'composer-input:' || new.id, new.input_revision::text);
  if event_id is not null then
    begin
      perform public.onboarding_reconcile_missions(new.user_id);
    exception when query_canceled or others then
      perform private.onboarding_mission_failure('mission_reward_pending', SQLSTATE, new.user_id, event_id);
    end;
  end if;
  return new;
exception when query_canceled or others then
  perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, new.user_id, null);
  return new;
end $$;
create trigger onboarding_composer_reply_saved after update of input_state on public.composer_conversations
  for each row execute function private.onboarding_composer_reply_saved();

create or replace function private.onboarding_mission_eligible(p_event private.onboarding_mission_events)
returns boolean language sql stable set search_path = '' as $$
  select p_event.action_time >= greatest(ns.opened_at, ns.launch_at)
    and ns.epoch = 'billing_v2_launch' and account.is_anonymous = false
    and case
      when p_event.evidence_kind = 'prepared_reply_manual' and p_event.facts->>'proofKind' = 'saved_foreign_reply' then
        p_event.mission_id = 'prepare_first_reply'
        and (p_event.source_ref like 'reply-prepared:%' or p_event.source_ref like 'composer-input:%')
        and private.onboarding_mission_nonempty(p_event.facts->>'text')
        and p_event.facts->>'parentPostId' ~ '^[0-9]{1,20}$'
        and p_event.facts->>'parentAuthorId' ~ '^[0-9]{1,20}$'
        and p_event.facts->>'xAccountId' ~ '^[0-9]{1,20}$'
        and p_event.facts->>'parentAuthorId' <> p_event.facts->>'xAccountId'
      when p_event.evidence_kind in ('native_receipt', 'prepared_reply_manual')
        then private.onboarding_native_receipt_eligible(p_event)
      when p_event.evidence_kind = 'schedule_plan' then exists (
        select 1 from public.billing_native_schedule_transitions transition
        where transition.id::text = p_event.facts->>'transitionId'
          and transition.account_id = p_event.account_id and transition.achieved_at = p_event.action_time
          and p_event.source_ref = 'schedule-transition:' || transition.id
          and transition.plan_id::text = p_event.facts->>'planId'
          and transition.post_id::text = p_event.facts->>'postId'
          and transition.plan_revision::text = p_event.proof_revision
          and transition.preview_digest = p_event.facts->>'previewDigest'
      )
      else private.onboarding_mission_nonempty(p_event.facts->>'text')
    end
  from public.ai_mission_namespaces ns join auth.users account on account.id = ns.account_id
  where ns.account_id = p_event.account_id;
$$;

revoke all on function private.onboarding_foreign_reply_parent(uuid,uuid,text,text) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_capture_saved_reply(uuid,uuid,text,text,text,text,text) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_composer_reply_saved() from public,anon,authenticated,service_role;
revoke all on function public.onboarding_capture_reply_prepared(uuid,uuid,text,text,text,uuid) from public,anon,authenticated,service_role;
revoke all on function public.onboarding_capture_reply_delivery(uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.onboarding_capture_reply_prepared(uuid,uuid,text,text,text,uuid) to service_role;
grant execute on function public.onboarding_capture_reply_delivery(uuid,text) to service_role;
commit;
