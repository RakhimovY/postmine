begin;

create table private.onboarding_mission_events (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references auth.users(id) on delete cascade,
  mission_id text not null,
  evidence_kind text not null,
  source_ref text not null check (btrim(source_ref) <> ''),
  proof_revision text not null check (btrim(proof_revision) <> ''),
  action_time timestamptz not null,
  facts jsonb not null check (jsonb_typeof(facts) = 'object'),
  unique (account_id, mission_id, source_ref, proof_revision),
  check (
    (mission_id = 'confirm_about_me' and evidence_kind = 'confirmed_profile') or
    (mission_id = 'prepare_first_reply' and evidence_kind in ('prepared_reply_ai', 'prepared_reply_manual')) or
    (mission_id = 'create_post' and evidence_kind = 'saved_draft') or
    (mission_id = 'publish_post' and evidence_kind = 'native_receipt') or
    (mission_id = 'schedule_post' and evidence_kind = 'schedule_plan')
  )
);
create index onboarding_mission_events_owner on private.onboarding_mission_events(account_id, mission_id, action_time, id);
alter table private.onboarding_mission_events enable row level security;
revoke all on private.onboarding_mission_events from public, anon, authenticated, service_role;
create trigger onboarding_mission_events_immutable before update or delete on private.onboarding_mission_events
  for each row execute function private.billing_owned_immutable();

create function private.onboarding_mission_failure(p_stage text, p_state text, p_owner uuid, p_event uuid)
returns void language plpgsql set search_path = '' as $$
begin
  raise log '[ai-credits] %', jsonb_build_object('stage', p_stage, 'sqlstate', p_state,
    'accountId', p_owner, 'eventId', p_event);
end $$;

create function private.onboarding_mission_nonempty(p_text text)
returns boolean language sql immutable strict set search_path = '' as $$
  select p_text ~ U&'[^[:space:]\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]';
$$;

create function private.onboarding_mission_eligible(p_event private.onboarding_mission_events)
returns boolean language sql stable set search_path = '' as $$
  select p_event.action_time >= greatest(ns.opened_at, ns.launch_at)
    and ns.epoch = 'billing_v2_launch' and u.is_anonymous = false
    and private.onboarding_mission_nonempty(p_event.facts->>'text')
  from public.ai_mission_namespaces ns join auth.users u on u.id = ns.account_id
  where ns.account_id = p_event.account_id;
$$;

create function private.onboarding_award_mission(p_event_id uuid, p_owner uuid)
returns text language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare
  source private.onboarding_mission_events;
  ns public.ai_mission_namespaces;
  proof public.ai_accounting_evidence;
  result jsonb;
  request public.ai_credit_requests;
begin
  select * into source from private.onboarding_mission_events where id = p_event_id and account_id = p_owner;
  if not found then return 'pending'; end if;
  if private.onboarding_mission_eligible(source) is distinct from true then return 'ineligible'; end if;
  if exists (select 1 from public.ai_mission_achievements where account_id = p_owner
    and mission_id = source.mission_id and epoch = 'billing_v2_launch') then return 'replay'; end if;
  begin
    perform private.billing_lock_owner(p_owner);
    select * into ns from public.ai_mission_namespaces where account_id = p_owner for key share;
    if ns.account_id is null or private.onboarding_mission_eligible(source) is distinct from true then return 'ineligible'; end if;
    if source.evidence_kind = 'prepared_reply_ai' then
      select * into request from public.ai_credit_requests
        where account_id = p_owner and request_id = source.source_ref;
      if request.id is null or request.status is distinct from 'finalized' or request.funding_kind is distinct from 'user_metered'
        or request.resource is distinct from 'ai' or request.quote->>'actionId' is distinct from 'reply_generate'
        or request.reply_text is distinct from source.facts->>'text'
        or request.finalized_at is distinct from source.action_time
        or not exists (select 1 from public.ai_accounting_evidence e where e.account_id = p_owner
          and e.ref = request.result_ref and e.kind = 'result'
          and e.facts->>'requestRecordId' = request.id::text
          and e.facts->>'kind' = 'ai_result' and e.facts->>'text' = request.reply_text)
      then return 'ineligible'; end if;
    end if;
    if exists (select 1 from public.ai_mission_achievements where account_id = p_owner
      and mission_id = source.mission_id and epoch = ns.epoch) then return 'replay'; end if;
    insert into public.ai_accounting_evidence(ref, account_id, kind, facts)
    values ('mission-source:' || source.id, p_owner, 'mission', jsonb_build_object(
      'missionId', source.mission_id, 'proofRevision', source.proof_revision,
      'missionEpoch', ns.epoch, 'evidenceKind', source.evidence_kind,
      'sourceEventId', source.id, 'actionTime', source.action_time))
    returning * into proof;
    result := public.billing_grant_mission(p_owner, jsonb_build_object(
      'missionId', source.mission_id, 'proofRef', proof.ref, 'proofRevision', source.proof_revision,
      'achievedAt', proof.achieved_at, 'missionEpoch', ns.epoch, 'evidenceKind', source.evidence_kind));
    return result->>'disposition';
  exception
    when query_canceled then
      perform private.onboarding_mission_failure('mission_reward_pending', SQLSTATE, p_owner, source.id);
      return 'pending';
    when others then
      perform private.onboarding_mission_failure('mission_reward_pending', SQLSTATE, p_owner, source.id);
      return 'pending';
  end;
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, p_owner, p_event_id);
    return 'pending';
  when others then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, p_owner, p_event_id);
    return 'pending';
end $$;

create function public.onboarding_reconcile_missions(p_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare candidate record; outcomes jsonb := '[]'; disposition text;
begin
  if not exists (select 1 from auth.users where id = p_owner and is_anonymous = false)
    or not exists (select 1 from public.ai_mission_namespaces where account_id = p_owner)
  then return jsonb_build_object('outcomes', outcomes); end if;
  for candidate in
    select distinct on (event.mission_id) event.id, event.mission_id
    from private.onboarding_mission_events event
    where event.account_id = p_owner and private.onboarding_mission_eligible(event) is true
      and not exists (select 1 from public.ai_mission_achievements achievement
        where achievement.account_id = p_owner and achievement.mission_id = event.mission_id
          and achievement.epoch = 'billing_v2_launch')
    order by event.mission_id, event.action_time, event.id
  loop
    disposition := private.onboarding_award_mission(candidate.id, p_owner);
    outcomes := outcomes || jsonb_build_array(jsonb_build_object('missionId', candidate.mission_id, 'disposition', disposition));
  end loop;
  return jsonb_build_object('outcomes', outcomes);
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_recovery_pending', SQLSTATE, p_owner, null);
    return jsonb_build_object('outcomes', '[]'::jsonb, 'pending', true);
  when others then
    perform private.onboarding_mission_failure('mission_recovery_pending', SQLSTATE, p_owner, null);
    return jsonb_build_object('outcomes', '[]'::jsonb, 'pending', true);
end $$;

create function public.onboarding_record_mission_event(
  p_owner uuid, p_mission text, p_source_kind text, p_source_ref text, p_action_time timestamptz
) returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare source private.onboarding_mission_events; request public.ai_credit_requests; disposition text;
begin
  if p_mission not in ('confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post')
    or p_mission is null or p_action_time is null then
    return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  if p_source_kind = 'semantic_event' then
    select * into source from private.onboarding_mission_events
      where id = p_source_ref::uuid and account_id = p_owner and mission_id = p_mission;
    if source.id is null then return jsonb_build_object('disposition', 'pending', 'reason', 'source_unavailable'); end if;
    if source.action_time is distinct from p_action_time then
      return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  elsif p_source_kind = 'ai_reply_request' and p_mission = 'prepare_first_reply' then
    select * into request from public.ai_credit_requests where account_id = p_owner and request_id = p_source_ref;
    if request.id is null then return jsonb_build_object('disposition', 'pending', 'reason', 'source_unavailable'); end if;
    if request.funding_kind is distinct from 'user_metered' or request.status is distinct from 'finalized' or request.resource is distinct from 'ai'
      or request.quote->>'actionId' is distinct from 'reply_generate'
      or request.finalized_at is distinct from p_action_time or private.onboarding_mission_nonempty(request.reply_text) is distinct from true
      or not exists (select 1 from public.ai_accounting_evidence e where e.account_id = p_owner
        and e.ref = request.result_ref and e.kind = 'result' and e.facts->>'kind' = 'ai_result'
        and e.facts->>'requestRecordId' = request.id::text and e.facts->>'text' = request.reply_text)
    then return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
    if not exists (select 1 from public.ai_mission_namespaces ns join auth.users u on u.id = ns.account_id
      where ns.account_id = p_owner and u.is_anonymous = false
        and p_action_time >= greatest(ns.opened_at, ns.launch_at))
    then return jsonb_build_object('disposition', 'ineligible', 'reason', 'outside_namespace'); end if;
    insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (p_owner, p_mission, 'prepared_reply_ai', request.request_id, request.result_ref, request.finalized_at,
      jsonb_build_object('text', request.reply_text, 'requestRecordId', request.id))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing;
    select * into source from private.onboarding_mission_events where account_id = p_owner
      and mission_id = p_mission and source_ref = request.request_id and proof_revision = request.result_ref;
  else return jsonb_build_object('disposition', 'ineligible', 'reason', 'source_mismatch'); end if;
  disposition := private.onboarding_award_mission(source.id, p_owner);
  perform public.onboarding_reconcile_missions(p_owner);
  return jsonb_build_object('disposition', disposition,
    'reason', case disposition when 'pending' then 'reward_pending' when 'ineligible' then 'outside_namespace' else null end);
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, p_owner, null);
    return jsonb_build_object('disposition', 'pending', 'reason', 'reward_pending');
  when others then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, p_owner, null);
    return jsonb_build_object('disposition', 'pending', 'reason', 'reward_pending');
end $$;

create function private.onboarding_profile_mission() returns trigger
language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare owner_id uuid; about text; event_id uuid;
begin
  if new.profile_state is distinct from 'confirmed'
    or (auth.role() is not null and auth.role() <> 'service_role') then return new; end if;
  select workspace.owner_id, profile.onboarding->>'about_me' into owner_id, about
    from public.workspaces workspace join public.projects project on project.workspace_id = workspace.id
    join public.project_profiles profile on profile.project_id = project.id
    where workspace.id = new.workspace_id and project.id = new.project_id
      and exists (select 1 from public.social_accounts account where account.workspace_id = workspace.id
        and account.platform = 'x' and account.disconnected_at is null and account.meta->>'xUserId' = new.x_user_id);
  if owner_id is null or length(btrim(coalesce(about, ''))) not between 1 and 500
    or private.onboarding_mission_nonempty(about) is distinct from true then return new; end if;
  if exists (select 1 from public.ai_mission_achievements where account_id = owner_id
    and mission_id = 'confirm_about_me' and epoch = 'billing_v2_launch') then
    perform public.onboarding_reconcile_missions(owner_id);
    return new;
  end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (owner_id, 'confirm_about_me', 'confirmed_profile', 'profile:' || new.project_id,
      gen_random_uuid()::text, clock_timestamp(), jsonb_build_object('text', about, 'projectId', new.project_id,
        'workspaceId', new.workspace_id)) returning id into event_id;
  perform public.onboarding_reconcile_missions(owner_id);
  return new;
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, owner_id, event_id);
    return new;
  when others then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, owner_id, event_id);
    return new;
end $$;
create trigger onboarding_profile_mission after update of profile_state on public.onboarding_signals
  for each row when (new.profile_state = 'confirmed')
  execute function private.onboarding_profile_mission();

create function private.onboarding_draft_mission() returns trigger
language plpgsql security definer set search_path = '' set lock_timeout = '100ms' as $$
declare event_id uuid;
begin
  if auth.role() is not null and auth.role() <> 'service_role' then return new; end if;
  if new.status <> 'draft' or private.onboarding_mission_nonempty(new.source_text) is distinct from true
    or coalesce(new.draft_revision, 0) < 0 then return new; end if;
  if new.composer_parts is not null and (jsonb_array_length(new.composer_parts) = 0
    or new.source_text is distinct from private.composer_source_text(new.composer_parts))
  then return new; end if;
  if tg_op = 'UPDATE' and private.onboarding_mission_nonempty(old.source_text) is true then return new; end if;
  if not exists (select 1 from public.workspace_members member
    where member.workspace_id = new.workspace_id and member.user_id = new.author_id)
    or (new.project_id is not null and not exists (select 1 from public.projects project
      where project.id = new.project_id and project.workspace_id = new.workspace_id))
    or (new.conversation_id is not null and not exists (select 1 from public.composer_conversations conversation
      where conversation.id = new.conversation_id and conversation.user_id = new.author_id
        and conversation.project_id = new.project_id and conversation.workspace_id = new.workspace_id
        and conversation.input_state #>> '{replySource,kind}' is distinct from 'reply_conversation'))
  then return new; end if;
  if exists (select 1 from public.ai_mission_achievements where account_id = new.author_id
    and mission_id = 'create_post' and epoch = 'billing_v2_launch') then
    perform public.onboarding_reconcile_missions(new.author_id);
    return new;
  end if;
  insert into private.onboarding_mission_events(account_id, mission_id, evidence_kind, source_ref, proof_revision, action_time, facts)
    values (new.author_id, 'create_post', 'saved_draft', 'draft:' || new.id, 'first_valid_save', clock_timestamp(),
      jsonb_build_object('text', new.source_text, 'postId', new.id, 'projectId', new.project_id,
        'workspaceId', new.workspace_id, 'draftRevision', new.draft_revision))
    on conflict (account_id, mission_id, source_ref, proof_revision) do nothing returning id into event_id;
  perform public.onboarding_reconcile_missions(new.author_id);
  return new;
exception
  when query_canceled then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, new.author_id, event_id);
    return new;
  when others then
    perform private.onboarding_mission_failure('mission_source_pending', SQLSTATE, new.author_id, event_id);
    return new;
end $$;
create trigger onboarding_draft_mission after insert or update of source_text, composer_parts on public.posts
  for each row execute function private.onboarding_draft_mission();

create function public.onboarding_read_missions(p_owner uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare ns public.ai_mission_namespaces; member public.ai_billing_release_members; legacy public.ai_accounting_evidence;
  missions jsonb; launch_exists boolean;
begin
  if not exists (select 1 from auth.users where id = p_owner and is_anonymous = false)
    or not exists (select 1 from public.billing_account where owner_id = p_owner)
  then raise exception 'missions_unavailable'; end if;
  select * into ns from public.ai_mission_namespaces where account_id = p_owner;
  select exists (select 1 from public.ai_billing_releases where mission_epoch = 'billing_v2_launch') into launch_exists;
  if ns.account_id is null then
    if exists (select 1 from public.ai_mission_achievements where account_id = p_owner)
      or exists (select 1 from public.ai_budget_periods where account_id = p_owner and source_kind = 'billing_v2_free_launch')
    then raise exception 'missions_unavailable'; end if;
    if not launch_exists then return jsonb_build_object('missions', '[]'::jsonb); end if;
    select * into member from public.ai_billing_release_members where account_id = p_owner;
    if member.classification = 'deferred_legacy_paid'
      and not exists (select 1 from public.ai_budget_periods where account_id = p_owner and source_kind = 'permanent_starter') then
      select * into legacy from public.ai_accounting_evidence where ref = member.legacy_proof_ref
        and account_id = p_owner and kind = 'legacy_paid' and facts->>'ownerId' = p_owner::text;
      if legacy.ref is not null and exists (select 1 from public.ai_billing_releases where ref = member.release_ref
        and mission_epoch = 'billing_v2_launch')
      then return jsonb_build_object('missions', '[]'::jsonb); end if;
    end if;
    raise exception 'missions_unavailable';
  end if;
  if ns.epoch <> 'billing_v2_launch' or not exists (select 1 from public.ai_billing_releases release
    where release.mission_epoch = ns.epoch and release.mission_launch_at = ns.launch_at)
    or not (
      exists (select 1 from public.ai_accounting_evidence lifecycle where lifecycle.ref = ns.authority_ref
        and lifecycle.account_id = p_owner and lifecycle.kind in ('permanent_create', 'permanent_convert'))
      or exists (select 1 from public.ai_billing_releases release join public.ai_billing_release_members membership
        on membership.release_ref = release.ref and membership.account_id = p_owner
        where release.ref = ns.authority_ref and release.mission_epoch = ns.epoch and release.mission_launch_at = ns.launch_at)
    )
  then raise exception 'missions_unavailable'; end if;
  if exists (select 1 from public.ai_mission_achievements achievement
    left join public.ai_accounting_evidence evidence on evidence.ref = achievement.evidence_ref
    left join public.ai_budget_periods source on source.id = achievement.grant_id
    where achievement.account_id = p_owner and (
      achievement.epoch <> ns.epoch or evidence.account_id is distinct from p_owner or evidence.kind is distinct from 'mission'
      or evidence.facts->>'missionId' is distinct from achievement.mission_id
      or evidence.facts->>'missionEpoch' is distinct from ns.epoch or source.account_id is distinct from p_owner
      or source.source_kind is distinct from 'mission' or source.resource is distinct from 'ai'
      or source.evidence_ref is distinct from achievement.evidence_ref
      or source.period_key is distinct from 'mission:' || ns.epoch || ':' || achievement.mission_id
      or source.grant_units is distinct from 50000000::bigint
      or evidence.achieved_at < greatest(ns.opened_at, ns.launch_at)
      or coalesce((evidence.facts->>'actionTime')::timestamptz, evidence.achieved_at) < greatest(ns.opened_at, ns.launch_at)))
  then raise exception 'missions_unavailable'; end if;
  select jsonb_agg(jsonb_build_object('id', closed.id, 'rewardAiCredits', 50,
    'state', case when achievement.grant_id is null then 'pending' else 'completed' end,
    'completedAt', case when achievement.grant_id is null then null else
      to_char(coalesce((evidence.facts->>'actionTime')::timestamptz, evidence.achieved_at) at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') end,
    'cta', jsonb_build_object('action', closed.id)) order by closed.ordinality) into missions
  from unnest(array['confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post'])
    with ordinality closed(id, ordinality)
  left join public.ai_mission_achievements achievement on achievement.account_id = p_owner
    and achievement.mission_id = closed.id and achievement.epoch = ns.epoch
  left join public.ai_accounting_evidence evidence on evidence.ref = achievement.evidence_ref;
  return jsonb_build_object('missions', missions);
end $$;

revoke all on function private.onboarding_mission_failure(text,text,uuid,uuid) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_mission_eligible(private.onboarding_mission_events) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_award_mission(uuid,uuid) from public,anon,authenticated,service_role;
revoke all on function private.onboarding_profile_mission() from public,anon,authenticated,service_role;
revoke all on function private.onboarding_draft_mission() from public,anon,authenticated,service_role;
revoke all on function public.onboarding_reconcile_missions(uuid) from public,anon,authenticated;
revoke all on function public.onboarding_record_mission_event(uuid,text,text,text,timestamptz) from public,anon,authenticated;
revoke all on function public.onboarding_read_missions(uuid) from public,anon,authenticated;
grant execute on function public.onboarding_reconcile_missions(uuid) to service_role;
grant execute on function public.onboarding_record_mission_event(uuid,text,text,text,timestamptz) to service_role;
grant execute on function public.onboarding_read_missions(uuid) to service_role;
revoke all on function private.onboarding_mission_nonempty(text) from public,anon,authenticated,service_role;
commit;
