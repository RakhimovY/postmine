begin;

alter table public.project_chat_turns add column if not exists user_reply_abandoned_at timestamptz;

create or replace function private.native_reply_binding(p_post uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('post',p.id,'user',p.author_id,'workspace',p.workspace_id,'project',p.project_id,
    'conversation',c.id,'turn',turn.id,'account',account.id,'x',c.input_state #>> '{replySource,xAccountId}',
    'target',c.input_state #>> '{replySource,targetPostId}',
    'kind',coalesce(c.input_state #>> '{replySource,targetKind}','inbox'))
  from public.posts p join public.composer_conversations c on c.id=p.conversation_id
    and c.user_id=p.author_id and c.workspace_id=p.workspace_id and c.project_id=p.project_id
    and c.input_state #>> '{replySource,kind}'='reply_conversation'
  left join public.project_chat_turns turn on turn.post_id=p.id and turn.conversation_id=c.id
    and turn.user_id=p.author_id and turn.workspace_id=p.workspace_id and turn.project_id=p.project_id
    and turn.authored_by='user' and turn.user_reply_idempotency_key is not null
  left join lateral (
    select a.id from public.social_accounts a where a.workspace_id=p.workspace_id and a.platform='x'
      and a.meta->>'xUserId'=c.input_state #>> '{replySource,xAccountId}'
    order by exists(select 1 from public.post_targets t where t.post_id=p.id and t.account_id=a.id) desc,
      exists(select 1 from public.reply_dispatch_exclusions e where e.post_id=p.id and e.account_id=a.id) desc,
      (a.disconnected_at is null) desc,a.created_at desc,a.id limit 1
  ) account on true
  where p.id=p_post;
$$;

create or replace function private.native_reply_lock_cards(p_posts uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
declare card record; participants uuid[]; bindings jsonb;
begin
  select jsonb_agg(b) into bindings from unnest(p_posts) id
    cross join lateral (select private.native_reply_binding(id) as b) binding where b is not null;
  for card in select distinct b->>'workspace' as workspace,b->>'account' as account,b->>'target' as target
    from jsonb_array_elements(coalesce(bindings,'[]')) b order by workspace,account,target
  loop
    if card.account is null then raise exception 'reply_account_unavailable'; end if;
    perform pg_advisory_xact_lock(hashtextextended(concat_ws(':',card.workspace,card.account,card.target),1606));
  end loop;
  select array_agg(distinct p.id order by p.id) into participants
    from jsonb_array_elements(coalesce(bindings,'[]')) b
    join public.composer_conversations c on c.workspace_id=(b->>'workspace')::uuid
      and c.input_state #>> '{replySource,kind}'='reply_conversation'
      and c.input_state #>> '{replySource,xAccountId}'=b->>'x'
      and c.input_state #>> '{replySource,targetPostId}'=b->>'target'
    join public.posts p on p.conversation_id=c.id and p.author_id=c.user_id
      and p.workspace_id=c.workspace_id and p.project_id=c.project_id
    where private.native_reply_binding(p.id)->>'account'=b->>'account'
      and (p.id=any(p_posts) or (
        not exists(select 1 from public.post_targets t where t.post_id=p.id)
        and exists(select 1 from public.project_chat_turns t where t.post_id=p.id and t.authored_by='user'
          and t.user_reply_idempotency_key is not null and t.user_reply_abandoned_at is null)));
  perform 1 from public.project_chat_turns where post_id=any(participants) and authored_by='user'
    and user_reply_idempotency_key is not null order by id for update;
  perform 1 from public.posts where id=any(participants) order by id for update;
  perform 1 from public.post_targets where post_id=any(participants) order by id for update;
end;
$$;

create or replace function private.native_reply_lock_post(p_post uuid, p_account uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare binding jsonb; checked jsonb;
begin
  binding:=private.native_reply_binding(p_post);
  if binding is null then return null; end if;
  if binding->>'account' is null or binding->>'x' !~ '^[0-9]{1,20}$'
    or binding->>'target' !~ '^[0-9]{1,20}$' then raise exception 'reply_account_unavailable'; end if;
  if p_account is not null and binding->>'account' is distinct from p_account::text
    then raise exception 'reply_account_unavailable'; end if;
  perform private.native_reply_lock_cards(array[p_post]);
  checked:=private.native_reply_binding(p_post);
  if checked is distinct from binding then raise exception 'reply_binding_changed'; end if;
  return binding;
end;
$$;

create or replace function private.native_reply_billing_locks(p_user uuid,p_workspace uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare owner_id uuid;
begin
  for owner_id in select id from (
    select p_user as id union select w.owner_id from public.workspaces w where w.id=p_workspace
  ) owners where id is not null order by id loop
    perform private.billing_lock_owner(owner_id);
  end loop;
end;
$$;

create or replace function private.native_reply_abandon_locked(p_post uuid, p_expired_only boolean) returns text
language plpgsql security definer set search_path = '' as $$
declare turn public.project_chat_turns;
begin
  select * into turn from public.project_chat_turns where post_id=p_post and authored_by='user'
    and user_reply_idempotency_key is not null;
  if not found then return 'not_native'; end if;
  if exists(select 1 from public.post_targets where post_id=p_post) then return 'targeted'; end if;
  if turn.user_reply_abandoned_at is not null then return 'abandoned'; end if;
  if p_expired_only and clock_timestamp()<turn.created_at+interval '15 minutes' then return 'pending'; end if;
  update public.project_chat_turns set user_reply_abandoned_at=clock_timestamp() where id=turn.id;
  delete from public.reply_dispatch_exclusions where post_id=p_post;
  return 'abandoned';
end;
$$;

create or replace function private.native_reply_terminal_marker() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.user_reply_abandoned_at is not null and new.user_reply_abandoned_at is distinct from old.user_reply_abandoned_at
    then raise exception 'reply_abandoned'; end if;
  if old.user_reply_abandoned_at is null and new.user_reply_abandoned_at is not null
    and exists(select 1 from public.post_targets where post_id=new.post_id) then raise exception 'reply_targeted'; end if;
  return new;
end;
$$;
drop trigger if exists native_reply_terminal_marker on public.project_chat_turns;
create trigger native_reply_terminal_marker before update of user_reply_abandoned_at on public.project_chat_turns
  for each row execute function private.native_reply_terminal_marker();

create or replace function private.native_reply_admit_owner(p_post uuid, binding jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare holder uuid; other record; outcome text;
begin
  for other in select t.post_id from public.project_chat_turns t
    join public.composer_conversations c on c.id=t.conversation_id and c.user_id=t.user_id
      and c.workspace_id=t.workspace_id and c.project_id=t.project_id
    join public.posts p on p.id=t.post_id and p.author_id=t.user_id and p.workspace_id=t.workspace_id
      and p.project_id=t.project_id and p.conversation_id=c.id
    where t.post_id<>p_post and t.workspace_id=(binding->>'workspace')::uuid and t.authored_by='user'
      and t.user_reply_idempotency_key is not null and t.user_reply_abandoned_at is null
      and c.input_state #>> '{replySource,kind}'='reply_conversation'
      and c.input_state #>> '{replySource,xAccountId}'=binding->>'x'
      and c.input_state #>> '{replySource,targetPostId}'=binding->>'target'
      and not exists(select 1 from public.post_targets target where target.post_id=t.post_id)
    order by t.created_at,t.id
  loop
    perform private.native_reply_lock_post(other.post_id,(binding->>'account')::uuid);
    outcome:=private.native_reply_abandon_locked(other.post_id,true);
    if outcome='pending' then raise exception 'reply_send_in_flight'; end if;
  end loop;
  select post_id into holder from public.reply_dispatch_exclusions
    where workspace_id=(binding->>'workspace')::uuid and account_id=(binding->>'account')::uuid
      and target_post_id=binding->>'target';
  if holder=p_post then return; end if;
  if holder is not null then
    if binding->>'kind'<>'own_post' and exists(select 1 from public.post_targets where post_id=holder and status='published')
      then raise exception 'reply_already_answered'; end if;
    raise exception 'reply_send_in_flight';
  end if;
  if binding->>'kind'<>'own_post' and exists(select 1 from public.replies_response_evidence
    where workspace_id=(binding->>'workspace')::uuid and x_account_id=binding->>'x'
      and target_post_id=binding->>'target' and state='confirmed') then raise exception 'reply_already_answered'; end if;
  if exists(select 1 from public.post_targets target join public.posts p on p.id=target.post_id
    join public.composer_conversations c on c.id=p.conversation_id and c.user_id=p.author_id
      and c.workspace_id=p.workspace_id and c.project_id=p.project_id
    where p.id<>p_post and p.workspace_id=(binding->>'workspace')::uuid
      and c.input_state #>> '{replySource,kind}'='reply_conversation'
      and c.input_state #>> '{replySource,xAccountId}'=binding->>'x'
      and c.input_state #>> '{replySource,targetPostId}'=binding->>'target'
      and (target.dispatch_state is not null or target.error_code='publish_outcome_unknown'
        or target.status in ('queued','publishing')
        or (binding->>'kind'<>'own_post' and target.status='published'))) then raise exception 'reply_send_in_flight'; end if;
  insert into public.reply_dispatch_exclusions(workspace_id,account_id,target_post_id,post_id)
    values((binding->>'workspace')::uuid,(binding->>'account')::uuid,binding->>'target',p_post);
end;
$$;

create or replace function private.native_reply_turn_admission() returns trigger
language plpgsql security definer set search_path = '' as $$
declare binding jsonb;
begin
  if new.authored_by is distinct from 'user' or new.user_reply_idempotency_key is null then return new; end if;
  binding:=private.native_reply_lock_post(new.post_id);
  if binding is null or binding->>'turn' is distinct from new.id::text then raise exception 'reply_binding_changed'; end if;
  perform private.native_reply_admit_owner(new.post_id,binding);
  return new;
end;
$$;
drop trigger if exists native_reply_turn_admission on public.project_chat_turns;
create trigger native_reply_turn_admission after insert on public.project_chat_turns
  for each row execute function private.native_reply_turn_admission();

create or replace function private.native_reply_first_target(p_post uuid, p_account uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare binding jsonb; turn public.project_chat_turns;
begin
  binding:=private.native_reply_lock_post(p_post,p_account);
  if binding is null or binding->>'turn' is null then return null; end if;
  select * into strict turn from public.project_chat_turns where id=(binding->>'turn')::uuid;
  if turn.user_reply_abandoned_at is not null then return 'reply_abandoned'; end if;
  if exists(select 1 from public.post_targets where post_id=p_post) then return null; end if;
  if exists(select 1 from public.posts where id=p_post and source_chat_turn_id is distinct from turn.id)
    then raise exception 'reply_binding_changed'; end if;
  if private.native_reply_abandon_locked(p_post,true)='abandoned' then return 'reply_abandoned'; end if;
  perform private.native_reply_admit_owner(p_post,binding);
  return null;
end;
$$;

create or replace function private.native_reply_target_fence() returns trigger
language plpgsql security definer set search_path = '' as $$
declare binding jsonb; refusal text;
begin
  binding:=private.native_reply_binding(new.post_id);
  if binding is null or binding->>'turn' is null then return new; end if;
  refusal:=private.native_reply_first_target(new.post_id,new.account_id);
  if refusal is not null then raise exception '%',refusal; end if;
  if exists(select 1 from public.post_targets where post_id=new.post_id) then raise exception 'reply_targeted'; end if;
  if new.payload #>> '{publicationIntent,kind}' is distinct from 'reply'
    or new.payload #>> '{publicationIntent,targetPostId}' is distinct from binding->>'target'
    or coalesce(new.payload #>> '{publicationIntent,targetKind}','inbox') is distinct from binding->>'kind'
    then raise exception 'reply_intent_missing'; end if;
  if not exists(select 1 from public.reply_dispatch_exclusions where post_id=new.post_id
    and workspace_id=(binding->>'workspace')::uuid and account_id=new.account_id
    and target_post_id=binding->>'target') then raise exception 'reply_send_in_flight'; end if;
  return new;
end;
$$;
drop trigger if exists native_reply_target_fence on public.post_targets;
create trigger native_reply_target_fence before insert on public.post_targets
  for each row execute function private.native_reply_target_fence();

create or replace function public.abandon_native_reply(
  p_user uuid,p_workspace uuid,p_project uuid,p_turn uuid,p_expired_only boolean default false
) returns text language plpgsql security definer set search_path = '' as $$
declare post_id uuid; binding jsonb;
begin
  select t.post_id into post_id from public.project_chat_turns t where t.id=p_turn and t.user_id=p_user
    and t.workspace_id=p_workspace and t.project_id=p_project and t.authored_by='user'
    and t.user_reply_idempotency_key is not null;
  if not found then return 'not_native'; end if;
  binding:=private.native_reply_lock_post(post_id);
  if binding is null or binding->>'turn' is distinct from p_turn::text then return 'not_native'; end if;
  return private.native_reply_abandon_locked(post_id,p_expired_only);
end;
$$;

create or replace function public.expire_native_replies() returns integer
language plpgsql security definer set search_path = '' as $$
declare candidate uuid; candidates uuid[]; abandoned integer:=0;
begin
  select array_agg(t.post_id order by t.id) into candidates from public.project_chat_turns t join public.posts p on p.id=t.post_id
    join public.composer_conversations c on c.id=t.conversation_id and c.user_id=t.user_id
      and c.workspace_id=t.workspace_id and c.project_id=t.project_id
    where t.authored_by='user' and t.user_reply_idempotency_key is not null and t.user_reply_abandoned_at is null
      and t.created_at+interval '15 minutes'<=clock_timestamp()
      and c.input_state #>> '{replySource,kind}'='reply_conversation'
      and p.author_id=t.user_id and p.workspace_id=t.workspace_id and p.project_id=t.project_id and p.conversation_id=c.id
      and not exists(select 1 from public.post_targets target where target.post_id=p.id)
  ;
  perform private.native_reply_lock_cards(candidates);
  foreach candidate in array coalesce(candidates,'{}'::uuid[]) loop
    perform private.native_reply_lock_post(candidate);
    if private.native_reply_abandon_locked(candidate,true)='abandoned' then abandoned:=abandoned+1; end if;
  end loop;
  return abandoned;
end;
$$;

revoke all on function public.abandon_native_reply(uuid,uuid,uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.abandon_native_reply(uuid,uuid,uuid,uuid,boolean) to service_role;
revoke all on function public.expire_native_replies() from public,anon,authenticated;
grant execute on function public.expire_native_replies() to service_role;

create or replace function private.billing_native_lock_target(p_target uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare owner_id uuid; post_id uuid;
begin
 select w.owner_id,p.id into owner_id,post_id from public.post_targets t
 join public.posts p on p.id=t.post_id join public.workspaces w on w.id=p.workspace_id where t.id=p_target;
 if owner_id is null then raise exception 'native_target_not_found'; end if;
 perform private.billing_lock_owner(owner_id);
 perform private.billing_permanent(owner_id);
 perform private.native_reply_lock_post(post_id);
 perform 1 from public.posts where id=post_id for update;
 perform 1 from public.post_targets where id=p_target for update;
 return owner_id;
end $$;

create or replace function public.claim_composer_publication(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_turn_id uuid,
  p_preview_id uuid,
  p_account_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_native_refusal text;
  v public.composer_publish_previews%rowtype;
  p public.posts%rowtype;
  t public.post_targets%rowtype;
  image jsonb;
  v_project_url text;
begin
  select * into v from public.composer_publish_previews
  where id = p_preview_id and user_id = p_user_id and workspace_id = p_workspace_id
    and project_id = p_project_id and turn_id = p_turn_id;
  if not found then raise exception 'publish_preview_changed'; end if;
  v_native_refusal:=private.native_reply_first_target(v.post_id,p_account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
  select * into p from public.posts
  where id = v.post_id and author_id = p_user_id and workspace_id = p_workspace_id
    and project_id = p_project_id
  for update;
  if not found
    or p.source_chat_turn_id is distinct from p_turn_id
    or p.draft_revision is distinct from v.draft_revision
    or p.media_revision <> v.media_revision
    or v.account_id <> p_account_id
  then raise exception 'publish_preview_changed'; end if;
  if p.source_text is distinct from v.source_text
    or not exists(select 1 from public.composer_publish_previews where id = p_preview_id)
  then raise exception 'publish_preview_changed'; end if;
  perform 1 from public.social_accounts
  where id = p_account_id and workspace_id = p_workspace_id and account_ref = v.account_ref
    and disconnected_at is null and status <> 'expired';
  if not found then raise exception 'not_connected'; end if;

  select * into t from public.post_targets where post_id = p.id limit 1;
  if found then return jsonb_build_object('target', to_jsonb(t), 'claimed', false); end if;
  if p.status <> 'draft' then raise exception 'publish_in_progress'; end if;
  if v.product_link_revision is null
    or p.product_link_revision is distinct from v.product_link_revision
    or coalesce((v.payload->>'preserveBodyLinks')::boolean, false) is distinct from true
  then raise exception 'publish_preview_changed'; end if;

  select nullif(btrim(project.url), '') into v_project_url
  from public.projects project
  where project.id = p_project_id and project.workspace_id = p_workspace_id
  for share;
  if not found then raise exception 'publish_preview_changed'; end if;
  if p.product_link_included then
    if v_project_url is null
      or v.product_link_url is distinct from v_project_url
      or nullif(btrim(v.payload->>'xLink'), '') is distinct from v_project_url
    then raise exception 'publish_preview_changed'; end if;
  elsif v.product_link_url is not null or nullif(btrim(v.payload->>'xLink'), '') is not null then
    raise exception 'publish_preview_changed';
  end if;

  for image in select value from jsonb_array_elements(v.payload->'privateMedia'->'images') loop
    perform 1 from public.post_image_assets a
    join public.post_image_refs r on r.asset_id = a.id
    where a.id = (image->>'assetId')::uuid and r.post_id = p.id and a.state = 'ready'
      and a.sha256 = image->>'sha256' and a.user_id = p_user_id
      and a.project_id = p_project_id and a.workspace_id = p_workspace_id
    for update of a;
    if not found then raise exception 'image_not_ready'; end if;
  end loop;
  update public.posts set status = 'publishing', claimed_at = now() where id = p.id;
  insert into public.post_targets(post_id, platform, account_id, payload, status)
  values(p.id, 'x', p_account_id, v.payload, 'publishing')
  returning * into t;
  insert into public.post_image_plan_refs(target_id, asset_id)
  select t.id, (value->>'assetId')::uuid
  from jsonb_array_elements(v.payload->'privateMedia'->'images');
  return jsonb_build_object('target', to_jsonb(t), 'claimed', true);
end;
$$;

create or replace function public.claim_composer_entry_publication(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_post_id uuid, p_preview_id uuid, p_account_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_native_refusal text;
  v public.composer_publish_previews%rowtype;
  p public.posts%rowtype;
  t public.post_targets%rowtype;
  v_image jsonb;
  v_project_url text;
begin
  select * into v from public.composer_publish_previews
   where id = p_preview_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id and post_id = p_post_id and turn_id is null;
  if not found then raise exception 'publish_preview_changed'; end if;
  v_native_refusal:=private.native_reply_first_target(v.post_id,p_account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
  select * into p from public.posts
   where id = v.post_id and author_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id
   for update;
  if not found then raise exception 'publish_preview_changed'; end if;

  select * into t from public.post_targets where post_id = p.id order by created_at limit 1;
  if found then return jsonb_build_object('target', to_jsonb(t), 'claimed', false); end if;

  if p.draft_revision is distinct from v.draft_revision
    or p.media_revision <> v.media_revision
    or coalesce(p.source_text, '') is distinct from v.source_text
    or v.account_id <> p_account_id
    or p.product_link_revision is distinct from v.product_link_revision
  then raise exception 'publish_preview_changed'; end if;
  if p.status <> 'draft' then raise exception 'publish_in_progress'; end if;
  perform 1 from public.social_accounts
   where id = p_account_id and workspace_id = p_workspace_id and account_ref = v.account_ref
     and disconnected_at is null and status <> 'expired';
  if not found then raise exception 'not_connected'; end if;

  select nullif(btrim(project.url), '') into v_project_url from public.projects project
   where project.id = p_project_id and project.workspace_id = p_workspace_id
   for share;
  if p.product_link_included then
    if v_project_url is null or v.product_link_url is distinct from v_project_url
      or nullif(btrim(v.payload->>'xLink'), '') is distinct from v_project_url
    then raise exception 'publish_preview_changed'; end if;
  elsif v.product_link_url is not null or nullif(btrim(v.payload->>'xLink'), '') is not null then
    raise exception 'publish_preview_changed';
  end if;

  update public.posts set status = 'publishing', claimed_at = now(), composer_last_error = null where id = p.id;
  perform private.materialize_post_schedule_target(p.id, p_account_id, v.payload,
    p_user_id, p_workspace_id, p_project_id);
  update public.post_targets set status = 'publishing' where post_id = p.id returning * into t;
  return jsonb_build_object('target', to_jsonb(t), 'claimed', true);
exception when raise_exception then
  if sqlerrm = 'schedule_asset_not_ready' then raise exception 'image_not_ready'; end if;
  raise;
end;
$$;

create or replace function private.confirm_post_schedule_plan(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_preview_id uuid,
  p_digest text, p_action_id text, p_expected_plan_revision integer, p_now timestamptz, p_exclude_post_ids uuid[]
) returns jsonb language plpgsql set search_path = '' as $$
declare
  v_native_refusal text;
  v_preview public.post_schedule_previews%rowtype;
  v_post public.posts%rowtype;
  v_plan public.post_schedule_plans%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_gap integer;
  v_plan_id uuid;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'confirm', 'projectId', p_project_id,
    'previewId', p_preview_id, 'digest', p_digest, 'expectedPlanRevision', p_expected_plan_revision)::text);
  select * into v_preview from public.post_schedule_previews where id = p_preview_id and user_id = p_user_id
    and workspace_id = p_workspace_id and project_id = p_project_id;
  if not found or v_preview.digest <> p_digest then raise exception 'schedule_stale_preview'; end if;
  if coalesce(v_preview.expected_plan_revision, -1) is distinct from coalesce(p_expected_plan_revision, -1) then raise exception 'schedule_revision_conflict'; end if;
  perform private.native_reply_billing_locks(p_user_id,p_workspace_id);
  v_native_refusal:=private.native_reply_first_target(v_preview.post_id,v_preview.account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_preview.account_id::text, 0));
  select * into v_post from public.posts where id = v_preview.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;
  select * into v_action from public.post_schedule_actions where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', v_action.result->>'planId', 'replayed', true);
  end if;
  if coalesce(v_post.draft_revision, 0) is distinct from v_preview.expected_revision
    or v_post.media_revision is distinct from v_preview.expected_media_revision
    or v_post.product_link_revision is distinct from v_preview.expected_link_revision
    or coalesce(v_post.source_text, '') is distinct from v_preview.content
    or coalesce(v_post.publication_intent, jsonb_build_object('kind', 'standalone')) is distinct from v_preview.publication_intent
    then raise exception 'schedule_stale_preview'; end if;
  perform private.assert_post_schedule_mutable(v_post);
  if v_preview.instant_utc <= p_now then raise exception 'schedule_invalid_time'; end if;
  select * into v_plan from public.post_schedule_plans where post_id = v_preview.post_id for update;
  if found and v_plan.lifecycle <> 'canceled' then
    if p_expected_plan_revision is null or v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  elsif p_expected_plan_revision is not null then raise exception 'schedule_revision_conflict'; end if;
  if v_preview.kind = 'auto' then
    v_gap := coalesce((v_preview.auto_constraints->>'gapMinutes')::integer, 0);
    if v_gap <= 0 then raise exception 'schedule_invalid_time'; end if;
    if private.post_schedule_batch_gap_conflict(v_preview.account_id, v_preview.instant_utc, v_gap, v_preview.post_id, p_exclude_post_ids)
      then raise exception 'schedule_slot_conflict'; end if;
  end if;
  if v_plan.id is null then
    insert into public.post_schedule_plans(
      post_id, user_id, workspace_id, project_id, account_id, approved_revision,
      approved_media_revision, approved_link_revision, instant_utc, display_timezone,
      input_local, auto_constraints, content, ordered_assets, publication_intent, link_choice, payload, preview_digest
    ) values (
      v_preview.post_id, p_user_id, p_workspace_id, p_project_id, v_preview.account_id,
      v_preview.expected_revision, v_preview.expected_media_revision, v_preview.expected_link_revision,
      v_preview.instant_utc, v_preview.display_timezone, v_preview.input_local, v_preview.auto_constraints,
      v_preview.content, v_preview.ordered_assets, v_preview.publication_intent, v_preview.link_choice, v_preview.payload, v_preview.digest
    ) returning id into v_plan_id;
  else
    update public.post_schedule_plans set account_id = v_preview.account_id, plan_revision = plan_revision + 1,
      approved_revision = v_preview.expected_revision, approved_media_revision = v_preview.expected_media_revision,
      approved_link_revision = v_preview.expected_link_revision, instant_utc = v_preview.instant_utc,
      display_timezone = v_preview.display_timezone, input_local = v_preview.input_local,
      auto_constraints = v_preview.auto_constraints, content = v_preview.content, ordered_assets = v_preview.ordered_assets,
      publication_intent = v_preview.publication_intent, link_choice = v_preview.link_choice, payload = v_preview.payload,
      preview_digest = v_preview.digest, lifecycle = 'scheduled',
      working_revision = case when v_preview.kind = 'update' then null else working_revision end,
      working_content = case when v_preview.kind = 'update' then null else working_content end,
      working_assets = case when v_preview.kind = 'update' then null else working_assets end,
      working_intent = case when v_preview.kind = 'update' then null else working_intent end,
      working_link = case when v_preview.kind = 'update' then null else working_link end
      where id = v_plan.id returning id into v_plan_id;
  end if;
  update public.posts set status = 'scheduled', scheduled_at = v_preview.instant_utc, claimed_at = null where id = v_preview.post_id;
  perform private.materialize_post_schedule_target(v_preview.post_id, v_preview.account_id, v_preview.payload, p_user_id, p_workspace_id, p_project_id);
  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'confirm', v_request_digest, jsonb_build_object('planId', v_plan_id));
  return jsonb_build_object('planId', v_plan_id, 'replayed', false);
end;
$$;

create or replace function public.apply_post_schedule_working(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_plan_id uuid,
  p_expected_plan_revision integer, p_expected_post_revision integer, p_action_id text, p_now timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_native_refusal text;
  v_plan public.post_schedule_plans%rowtype;
  v_post public.posts%rowtype;
  v_account public.social_accounts%rowtype;
  v_action public.post_schedule_actions%rowtype;
  v_request_digest text;
  v_assets jsonb;
  v_asset jsonb;
  v_payload jsonb;
  v_digest text;
  v_post_revision integer;
  v_media_revision integer;
  v_link_revision integer;
begin
  v_request_digest := md5(jsonb_build_object('operation', 'applyWorking',
    'projectId', p_project_id, 'planId', p_plan_id,
    'expectedPlanRevision', p_expected_plan_revision,
    'expectedPostRevision', p_expected_post_revision)::text);
  select * into v_plan from public.post_schedule_plans
   where id = p_plan_id and user_id = p_user_id and workspace_id = p_workspace_id
     and project_id = p_project_id;
  if not found then raise exception 'schedule_not_found'; end if;

  perform private.native_reply_billing_locks(p_user_id,p_workspace_id);
  v_native_refusal:=private.native_reply_first_target(v_plan.post_id,v_plan.account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text, 0));
  select * into v_post from public.posts where id = v_plan.post_id for update;
  if not found then raise exception 'schedule_not_found'; end if;

  select * into v_action from public.post_schedule_actions
   where user_id = p_user_id and action_id = p_action_id;
  if found then
    if v_action.request_digest <> v_request_digest then raise exception 'schedule_action_conflict'; end if;
    return jsonb_build_object('planId', v_action.result->>'planId', 'replayed', true);
  end if;
  select * into v_plan from public.post_schedule_plans where id = p_plan_id for update;
  if v_plan.plan_revision <> p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.lifecycle = 'canceled' then raise exception 'schedule_revision_conflict'; end if;
  if v_plan.working_revision is null then raise exception 'schedule_revision_conflict'; end if;
  if coalesce(v_post.draft_revision, 0) is distinct from p_expected_post_revision then
    raise exception 'schedule_revision_conflict';
  end if;
  if not exists (
    select 1 from public.post_targets t
     where t.post_id = v_post.id and private.post_schedule_safe_pre_dispatch(t)
  ) and v_post.status not in ('draft', 'scheduled') then
    raise exception 'schedule_revision_conflict';
  end if;
  perform private.assert_post_schedule_mutable(v_post);
  if v_plan.instant_utc <= p_now then raise exception 'schedule_invalid_time'; end if;

  select * into v_account from public.social_accounts where id = v_plan.account_id;
  if not found or v_account.disconnected_at is not null or v_account.status = 'expired' then
    raise exception 'schedule_account_not_ready';
  end if;

  if v_post.composer_parts is not null then
    return private.apply_composer_schedule_working(v_plan, v_post, v_account.language,
      p_user_id, p_workspace_id, p_project_id, p_action_id, v_request_digest);
  end if;

  v_asset := null;
  for v_asset in select value from jsonb_array_elements(v_plan.working_assets) loop
    perform 1 from public.post_image_assets a
     where a.id = (v_asset->>'assetId')::uuid and a.state = 'ready'
       and a.user_id = p_user_id and a.workspace_id = p_workspace_id and a.project_id = p_project_id
     for update of a;
    if not found then raise exception 'schedule_asset_not_ready'; end if;
  end loop;

  v_media_revision := v_post.media_revision + 1;
  v_link_revision := v_post.product_link_revision + 1;
  v_post_revision := coalesce(v_post.draft_revision, 0) + 1;
  delete from public.post_image_refs where post_id = v_plan.post_id;
  insert into public.post_image_refs(post_id, asset_id, ordinal, alt)
  select v_plan.post_id, (asset->>'assetId')::uuid, (ordinality - 1)::integer,
    coalesce(asset->>'alt', '')
  from jsonb_array_elements(v_plan.working_assets) with ordinality as t(asset, ordinality);
  update public.posts set
    source_text = v_plan.working_content,
    draft_revision = v_post_revision,
    media_revision = v_media_revision,
    publication_intent = case when v_plan.working_intent = '{"kind":"standalone"}'::jsonb
      then null else v_plan.working_intent end,
    product_link_included = (v_plan.working_link->>'kind' = 'reply'),
    product_link_revision = v_link_revision,
    status = 'scheduled',
    scheduled_at = v_plan.instant_utc,
    claimed_at = null
   where id = v_plan.post_id;

  v_assets := private.post_schedule_assets(v_plan.post_id, p_user_id, p_workspace_id, p_project_id, v_media_revision);
  if private.post_schedule_public_assets(v_assets) is distinct from v_plan.working_assets then
    raise exception 'schedule_asset_not_ready';
  end if;
  v_payload := private.post_schedule_payload(v_plan.post_id, p_user_id, p_workspace_id, p_project_id,
    v_media_revision, v_plan.working_content, v_account.language, v_plan.working_link,
    v_plan.working_intent, v_assets);
  v_digest := private.post_schedule_digest('update', v_plan.post_id, v_post_revision,
    v_media_revision, v_link_revision, v_plan.plan_revision, v_plan.account_id,
    v_plan.working_content, v_plan.working_assets, v_plan.working_intent, v_plan.working_link,
    v_plan.instant_utc, v_plan.display_timezone, v_plan.input_local, v_plan.auto_constraints);

  update public.post_schedule_plans set
    plan_revision = plan_revision + 1,
    approved_revision = v_post_revision,
    approved_media_revision = v_media_revision,
    approved_link_revision = v_link_revision,
    content = v_plan.working_content,
    ordered_assets = v_plan.working_assets,
    publication_intent = v_plan.working_intent,
    link_choice = v_plan.working_link,
    payload = v_payload,
    preview_digest = v_digest,
    lifecycle = 'scheduled',
    working_revision = null, working_content = null, working_assets = null,
    working_intent = null, working_link = null
   where id = p_plan_id;
  perform private.materialize_post_schedule_target(v_plan.post_id, v_plan.account_id, v_payload,
    p_user_id, p_workspace_id, p_project_id);

  insert into public.post_schedule_actions(user_id, action_id, operation, request_digest, result)
    values (p_user_id, p_action_id, 'applyWorking', v_request_digest, jsonb_build_object('planId', p_plan_id));
  return jsonb_build_object('planId', p_plan_id, 'replayed', false);
end;
$$;

create or replace function public.claim_post_schedule_publish_now(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_plan_id uuid,
 p_expected_plan_revision integer,p_action_id text,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_native_refusal text; v_plan public.post_schedule_plans; v_post public.posts; v_account public.social_accounts;
 v_action public.post_schedule_actions; v_request_digest text; v_claimed uuid;
begin
 v_request_digest:=md5(jsonb_build_object('operation','publishNow','projectId',p_project_id,
  'planId',p_plan_id,'expectedPlanRevision',p_expected_plan_revision)::text);
 select * into v_plan from public.post_schedule_plans where id=p_plan_id and user_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id;
 if not found then raise exception 'schedule_not_found'; end if;
 perform private.native_reply_billing_locks(p_user_id,p_workspace_id); perform private.billing_permanent(p_user_id);
  v_native_refusal:=private.native_reply_first_target(v_plan.post_id,v_plan.account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
 perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text,0));
 select * into v_post from public.posts where id=v_plan.post_id for update;
 if not found then raise exception 'schedule_not_found'; end if;
 select * into v_action from public.post_schedule_actions where user_id=p_user_id and action_id=p_action_id;
 if found then
  if v_action.request_digest<>v_request_digest then raise exception 'schedule_action_conflict'; end if;
  return jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,'replayed',true);
 end if;
 select * into v_plan from public.post_schedule_plans where id=p_plan_id for update;
 if v_plan.plan_revision<>p_expected_plan_revision or v_plan.lifecycle not in ('scheduled','missed')
  then raise exception 'schedule_revision_conflict'; end if;
 perform private.assert_post_schedule_mutable(v_post);
 select * into v_account from public.social_accounts where id=v_plan.account_id;
 if not found or v_account.disconnected_at is not null or v_account.status='expired' then raise exception 'schedule_account_not_ready'; end if;
 if exists(select 1 from public.post_image_refs r join public.post_image_assets i on i.id=r.asset_id
  where r.post_id=v_plan.post_id and (i.state<>'ready' or i.user_id<>p_user_id or i.workspace_id<>p_workspace_id or i.project_id<>p_project_id))
  then raise exception 'schedule_asset_not_ready'; end if;
 update public.posts set status='publishing',claimed_at=p_now where id=v_plan.post_id and status='scheduled' returning id into v_claimed;
 if v_claimed is null then raise exception 'schedule_claimed'; end if;
 update public.post_targets set status='queued' where post_id=v_plan.post_id and status='queued';
 update public.post_schedule_plans set lifecycle='scheduled',instant_utc=p_now,plan_revision=plan_revision+1 where id=p_plan_id;
 insert into public.post_schedule_actions(user_id,action_id,operation,request_digest,result)
  values(p_user_id,p_action_id,'publishNow',v_request_digest,jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,
   'projectId',p_project_id,'expectedPlanRevision',p_expected_plan_revision));
 return jsonb_build_object('planId',p_plan_id,'postId',v_plan.post_id,'replayed',false);
end $$;

create or replace function public.claim_post_schedule_retry(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_plan_id uuid,
 p_expected_plan_revision integer,p_action_id text,p_remaining boolean,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_native_refusal text; v_plan public.post_schedule_plans; v_post public.posts; v_target public.post_targets;
 v_account public.social_accounts; v_action public.post_schedule_actions; v_request_digest text; v_partial boolean;
begin
 v_request_digest:=md5(jsonb_build_object('operation',case when p_remaining then 'retryRemaining' else 'retry' end,
  'projectId',p_project_id,'planId',p_plan_id,'expectedPlanRevision',p_expected_plan_revision)::text);
 select * into v_plan from public.post_schedule_plans where id=p_plan_id and user_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id;
 if not found then raise exception 'schedule_not_found'; end if;
 perform private.native_reply_billing_locks(p_user_id,p_workspace_id); perform private.billing_permanent(p_user_id);
  v_native_refusal:=private.native_reply_first_target(v_plan.post_id,v_plan.account_id);
  if v_native_refusal is not null then return jsonb_build_object('refused',v_native_refusal); end if;
 perform pg_advisory_xact_lock(hashtextextended(v_plan.account_id::text,0));
 select * into v_post from public.posts where id=v_plan.post_id for update;
 if not found then raise exception 'schedule_not_found'; end if;
 select * into v_action from public.post_schedule_actions where user_id=p_user_id and action_id=p_action_id;
 if found then
  if v_action.request_digest<>v_request_digest then raise exception 'schedule_action_conflict'; end if;
  return jsonb_build_object('planId',p_plan_id,'targetId',v_action.result->>'targetId','replayed',true);
 end if;
 select * into v_plan from public.post_schedule_plans where id=p_plan_id for update;
 if v_plan.plan_revision<>p_expected_plan_revision then raise exception 'schedule_revision_conflict'; end if;
 select * into v_target from public.post_targets where post_id=v_plan.post_id order by created_at limit 1 for update;
 if not found then raise exception 'schedule_revision_conflict'; end if;
 if v_target.account_id<>v_plan.account_id then raise exception 'schedule_account_not_ready'; end if;
 if v_target.dispatch_state is not null or v_target.error_code='publish_outcome_unknown' then raise exception 'schedule_outcome_unknown'; end if;
 v_partial:=v_target.status='published' and v_target.error_code='first_comment_failed';
 if p_remaining then
  if not (v_partial or (private.post_schedule_safe_pre_dispatch(v_target) and coalesce(jsonb_array_length(v_target.segment_state),0)>0))
   then raise exception 'schedule_claimed'; end if;
 else
  if not private.post_schedule_safe_pre_dispatch(v_target) then raise exception 'schedule_claimed'; end if;
 end if;
 select * into v_account from public.social_accounts where id=v_plan.account_id;
 if not found or v_account.disconnected_at is not null or v_account.status='expired' then raise exception 'schedule_account_not_ready'; end if;
 perform private.billing_native_explicit_resume(v_target.id);
 update public.posts set status='publishing',claimed_at=p_now where id=v_plan.post_id;
 update public.post_targets set status='publishing',error_code=null,error_message=null where id=v_target.id;
 insert into public.post_schedule_actions(user_id,action_id,operation,request_digest,result)
  values(p_user_id,p_action_id,case when p_remaining then 'retryRemaining' else 'retry' end,v_request_digest,
   jsonb_build_object('planId',p_plan_id,'targetId',v_target.id,'projectId',p_project_id,'expectedPlanRevision',p_expected_plan_revision));
 return jsonb_build_object('planId',p_plan_id,'targetId',v_target.id,'replayed',false);
end $$;

create or replace function private.materialize_post_schedule_target(
  p_post_id uuid, p_account_id uuid, p_payload jsonb, p_user_id uuid, p_workspace_id uuid, p_project_id uuid
) returns void language plpgsql set search_path = '' as $$
declare v_target_id uuid; v_image jsonb; v_native_refusal text; binding jsonb; existing public.post_targets;
begin
  v_native_refusal:=private.native_reply_first_target(p_post_id,p_account_id);
  if v_native_refusal is not null then raise exception '%',v_native_refusal; end if;
  binding:=private.native_reply_binding(p_post_id);
  if binding->>'turn' is not null then
    select * into existing from public.post_targets where post_id=p_post_id order by created_at limit 1;
    if found then
      if existing.account_id is distinct from p_account_id or existing.payload is distinct from p_payload
        then raise exception 'publish_preview_changed'; end if;
      return;
    end if;
  end if;
  delete from public.post_targets where post_id = p_post_id;
  insert into public.post_targets(post_id, platform, account_id, payload, status)
    values (p_post_id, 'x', p_account_id, p_payload, 'queued') returning id into v_target_id;
  for v_image in
    select distinct on (image->>'assetId') image from (
      select value as image from jsonb_array_elements(coalesce(p_payload->'privateMedia'->'images', '[]'::jsonb))
      union all
      select photo from jsonb_array_elements(coalesce(p_payload->'xParts', '[]'::jsonb)) as part(value),
        jsonb_array_elements(coalesce(part.value->'photos', '[]'::jsonb)) as photos(photo)
    ) frozen
  loop
    perform 1 from public.post_image_assets a
     join public.post_image_refs r on r.asset_id = a.id
     where a.id = (v_image->>'assetId')::uuid and r.post_id = p_post_id and a.state = 'ready'
       and a.sha256 = v_image->>'sha256' and a.user_id = p_user_id
       and a.workspace_id = p_workspace_id and a.project_id = p_project_id
     for update of a;
    if not found then raise exception 'schedule_asset_not_ready'; end if;
    insert into public.post_image_plan_refs(target_id, asset_id)
      values (v_target_id, (v_image->>'assetId')::uuid);
  end loop;
end;
$$;

create or replace function public.claim_target(p_target_id uuid) returns public.post_targets
language plpgsql security definer set search_path = '' as $$
declare r public.post_targets; post_id uuid;
begin
  select t.post_id into post_id from public.post_targets t where t.id=p_target_id;
  perform private.native_reply_lock_post(post_id);
  update public.post_targets set status='publishing' where id=p_target_id and status='queued' returning * into r;
  return r;
end;
$$;

create or replace function public.settle_composer_entry_failure(
 p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_post_id uuid
) returns boolean language plpgsql security definer set search_path='' as $$
declare v_post public.posts; v_target public.post_targets;
begin
 perform private.native_reply_billing_locks(p_user_id,p_workspace_id);
 perform private.native_reply_lock_post(p_post_id);
 if exists(select 1 from public.project_chat_turns where post_id=p_post_id and authored_by='user'
   and user_reply_idempotency_key is not null) then return false; end if;
 select * into v_post from public.posts where id=p_post_id and author_id=p_user_id
  and workspace_id=p_workspace_id and project_id=p_project_id for update;
 if not found or v_post.composer_parts is null or v_post.status not in ('publishing','done') then return false; end if;
 select * into v_target from public.post_targets where post_id=p_post_id order by created_at limit 1 for update;
 if not found or v_target.status not in ('failed','skipped') or v_target.dispatch_state is not null
  or coalesce(jsonb_array_length(v_target.segment_state),0)>0 or v_target.remote_post_id is not null
  or v_target.error_code in ('publish_outcome_unknown','native_quota_exhausted')
  or exists(select 1 from public.billing_native_dispatches d where d.target_id=v_target.id and d.state<>'closed')
  or exists(select 1 from public.billing_native_parts part join public.billing_native_dispatches d on d.id=part.dispatch_id
   where d.target_id=v_target.id and part.state in ('reserved','started'))
  then return false; end if;
 update public.post_schedule_plans set lifecycle='canceled',plan_revision=plan_revision+1 where post_id=p_post_id and lifecycle<>'canceled';
 delete from public.post_targets where id=v_target.id;
 delete from public.composer_publish_previews where post_id=p_post_id;
 update public.posts set status='draft',scheduled_at=null,claimed_at=null,updated_at=now(),
  composer_last_error=coalesce(nullif(btrim(v_target.error_message),''),v_target.error_code,'publish_failed') where id=p_post_id;
 return true;
end $$;

create or replace function private.home_native_reply(p_scope uuid,p_card uuid,p_request uuid default null) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('requestId',turn.user_reply_idempotency_key,'status',case
    when target.status='published' and target.remote_post_id ~ '^[1-9][0-9]*$' then 'sent'
    when target.post_id is null then 'pending'
    when target.dispatch_state is not null or target.error_code='publish_outcome_unknown' then 'unknown'
    when target.status in ('queued','publishing') then 'pending' else 'unavailable' end)
  from public.home_targets card join public.home_scopes s on s.id=card.scope_id
  join public.composer_conversations conversation on conversation.user_id=s.user_id and conversation.workspace_id=s.workspace_id
    and conversation.input_state->'replySource'->>'kind'='reply_conversation'
    and conversation.input_state->'replySource'->>'xAccountId'=s.x_account_id
    and conversation.input_state->'replySource'->>'targetPostId'=card.post_id
  join public.project_chat_turns turn on turn.conversation_id=conversation.id and turn.user_id=s.user_id
    and turn.workspace_id=s.workspace_id and turn.project_id=conversation.project_id and turn.authored_by='user'
    and turn.user_reply_idempotency_key is not null
  join public.posts post on post.id=turn.post_id and post.conversation_id=conversation.id and post.author_id=s.user_id
    and post.workspace_id=s.workspace_id and post.project_id=conversation.project_id
  left join public.post_targets target on target.post_id=post.id and target.platform='x'
  left join public.social_accounts account on account.id=target.account_id and account.workspace_id=s.workspace_id
    and account.platform='x' and account.meta->>'xUserId'=s.x_account_id
  where card.scope_id=p_scope and card.id=p_card and card.kind='reply'
    and (p_request is null or turn.user_reply_idempotency_key=p_request)
    and (target.post_id is not null or turn.user_reply_abandoned_at is null)
    and (target.post_id is null or account.id is not null)
  order by turn.created_at desc,turn.id limit 1;
$$;

create or replace function public.confirm_composer_schedule_batch(
  p_user_id uuid, p_workspace_id uuid, p_project_id uuid, p_items jsonb, p_action_id text, p_now timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_item jsonb; v_index bigint; v_result jsonb; v_posts uuid[];
  v_preview public.post_schedule_previews; v_refusal text;
  v_plans jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'schedule_not_found'; end if;
  perform private.native_reply_billing_locks(p_user_id,p_workspace_id);
  select array_agg(v.post_id) into v_posts from public.post_schedule_previews v
    join jsonb_array_elements(p_items) item on v.id=(item->>'previewId')::uuid
    where v.user_id=p_user_id and v.workspace_id=p_workspace_id and v.project_id=p_project_id;
  perform private.native_reply_lock_cards(v_posts);
  for v_item in select value from jsonb_array_elements(p_items) loop
    select * into v_preview from public.post_schedule_previews where id=(v_item->>'previewId')::uuid
      and user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id;
    if not found then raise exception 'schedule_not_found'; end if;
    v_refusal:=private.native_reply_first_target(v_preview.post_id,v_preview.account_id);
    if v_refusal is not null then return jsonb_build_object('refused',v_refusal); end if;
  end loop;
  for v_item, v_index in select value, ordinality from jsonb_array_elements(p_items) with ordinality loop
    v_result := public.confirm_post_schedule_plan(p_user_id, p_workspace_id, p_project_id,
      (v_item->>'previewId')::uuid, v_item->>'digest', p_action_id || ':' || v_index,
      (v_item->>'expectedPlanRevision')::integer, p_now);
    v_plans := v_plans || jsonb_build_array(v_result->>'planId');
  end loop;
  return jsonb_build_object('planIds', v_plans);
end;
$$;

create or replace function public.put_queue_schedule(
  p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_account_id uuid,
  p_rows jsonb,p_time_zone text,p_expected_revision integer,p_fingerprint jsonb,p_assignments jsonb,p_now timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_schedule public.queue_schedules%rowtype;
  v_eligible uuid[] := '{}'::uuid[];
  v_supplied uuid[]; v_posts uuid[]; v_refusal text;
  v_item jsonb;
  v_post public.posts%rowtype;
  v_preview public.post_schedule_previews%rowtype;
  v_instant timestamptz;
  v_constraints jsonb;
  v_moved jsonb := '[]'::jsonb;
  v_rows jsonb;
  v_reflow boolean;
begin
  perform private.validate_queue_schedule(p_rows,p_time_zone);
  perform public.read_queue_account_snapshot(p_user_id,p_workspace_id,p_project_id,p_account_id);
  perform private.native_reply_billing_locks(p_user_id,p_workspace_id);
  if exists(select 1 from jsonb_array_elements(p_assignments) item
    where not exists(select 1 from public.posts p where p.id=(item->>'id')::uuid
      and p.author_id=p_user_id and p.workspace_id=p_workspace_id and p.project_id=p_project_id))
    then raise exception 'queue_reflow_stale'; end if;
  select array_agg(id) into v_posts from (
    select pl.post_id as id from public.post_schedule_plans pl where pl.account_id=p_account_id and pl.lifecycle<>'canceled'
    union select (item->>'id')::uuid from jsonb_array_elements(p_assignments) item
  ) candidates;
  perform private.native_reply_lock_cards(v_posts);
  for v_item in select value from jsonb_array_elements(p_assignments) loop
    v_refusal:=private.native_reply_first_target((v_item->>'id')::uuid,p_account_id);
    if v_refusal is not null then return jsonb_build_object('refused',v_refusal); end if;
  end loop;
  perform pg_advisory_xact_lock(hashtextextended(p_account_id::text,0));
  select * into v_schedule from public.queue_schedules where user_id=p_user_id and workspace_id=p_workspace_id
    and project_id=p_project_id and account_id=p_account_id for update;
  if coalesce(v_schedule.revision,0) <> p_expected_revision then raise exception 'schedule_revision_conflict'; end if;
  select coalesce(jsonb_agg(r.value order by r.value->>'time'),'[]'::jsonb) into v_rows
    from jsonb_array_elements(p_rows) r where exists (select 1 from jsonb_array_elements(r.value->'days') d where d.value='true'::jsonb);
  v_reflow := v_schedule.revision is not null and v_schedule.rows <> v_rows and jsonb_array_length(v_rows) > 0;
  if v_reflow then
    perform p.id from public.posts p join public.post_schedule_plans pl on pl.post_id=p.id
      where pl.account_id=p_account_id and pl.lifecycle<>'canceled' order by p.id for update of p;
    if exists (
      select 1 from jsonb_array_elements(p_fingerprint) f join public.posts p on p.id=(f.value->>'id')::uuid
      where f.value->>'claimed'='false' and p.claimed_at is not null and f.value->>'linked'='true'
        and f.value->>'status'='scheduled'
    ) then raise exception 'schedule_claimed'; end if;
    if private.queue_account_snapshot(p_user_id,p_workspace_id,p_project_id,p_account_id) is distinct from p_fingerprint
      then raise exception 'queue_reflow_stale'; end if;
    select coalesce(array_agg(pl.post_id order by pl.post_id),'{}'::uuid[]) into v_eligible
      from public.post_schedule_plans pl join public.posts p on p.id=pl.post_id
      where pl.account_id=p_account_id and pl.user_id=p_user_id and pl.workspace_id=p_workspace_id and pl.project_id=p_project_id
        and pl.lifecycle='scheduled' and p.status::text='scheduled' and p.claimed_at is null
        and jsonb_typeof(pl.auto_constraints->'queueSlot')='object' and pl.instant_utc>p_now+interval '2 minutes'
        and exists (select 1 from private.queue_schedule_slots(v_schedule.rows,v_schedule.time_zone,
          p_now+interval '2 minutes',pl.instant_utc+interval '1 day') s where s.at=pl.instant_utc);
    select coalesce(array_agg((a.value->>'id')::uuid order by (a.value->>'id')::uuid),'{}'::uuid[]) into v_supplied from jsonb_array_elements(p_assignments) a;
    if v_eligible is distinct from v_supplied then raise exception 'queue_reflow_stale'; end if;
    for v_item in select value from jsonb_array_elements(p_assignments) loop
      v_instant := (v_item->>'to')::timestamptz;
      if not exists (select 1 from public.post_schedule_plans where post_id=(v_item->>'id')::uuid
        and plan_revision=(v_item->>'planRevision')::integer and instant_utc=(v_item->>'from')::timestamptz)
        then raise exception 'queue_reflow_stale'; end if;
      if not exists (select 1 from private.queue_schedule_slots(v_rows,p_time_zone,p_now+interval '2 minutes',v_instant+interval '1 day') s where s.at=v_instant)
        then raise exception 'schedule_invalid_time'; end if;
      if private.post_schedule_batch_gap_conflict(p_account_id,v_instant,30,(v_item->>'id')::uuid,v_eligible)
        or exists (select 1 from jsonb_array_elements(p_assignments) other where other.value->>'id'<>v_item->>'id'
          and abs(extract(epoch from ((other.value->>'to')::timestamptz-v_instant)))<1800)
        then raise exception 'schedule_slot_conflict'; end if;
    end loop;
  elsif jsonb_array_length(p_assignments)<>0 then raise exception 'queue_reflow_stale'; end if;
  if v_schedule.revision is null then
    insert into public.queue_schedules(user_id,workspace_id,project_id,account_id,rows,time_zone)
      values(p_user_id,p_workspace_id,p_project_id,p_account_id,v_rows,p_time_zone) returning * into v_schedule;
  else
    update public.queue_schedules set rows=v_rows,time_zone=p_time_zone,revision=revision+1
      where user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id and account_id=p_account_id
      returning * into v_schedule;
  end if;
  for v_item in select value from jsonb_array_elements(p_assignments) loop
    v_instant := (v_item->>'to')::timestamptz;
    if v_instant=(v_item->>'from')::timestamptz then continue; end if;
    select * into v_post from public.posts where id=(v_item->>'id')::uuid;
    v_constraints := jsonb_build_object('localDates',jsonb_build_array(to_char(v_instant at time zone p_time_zone,'YYYY-MM-DD')),
      'windowStart',to_char(v_instant at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'windowEnd',to_char((v_instant+interval '1 day') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'gapMinutes',30,
      'queueSlot',jsonb_build_object('scheduleRevision',v_schedule.revision,'slotLocal',to_char(v_instant at time zone p_time_zone,'YYYY-MM-DD"T"HH24:MI'),'timeZone',p_time_zone));
    v_preview := private.create_post_schedule_preview(p_user_id,p_workspace_id,p_project_id,v_post.id,
      coalesce(v_post.draft_revision,0),p_account_id,'auto',v_instant,p_time_zone,null,v_constraints,
      (v_item->>'planRevision')::integer,null,p_now,v_eligible);
    perform private.confirm_post_schedule_plan(p_user_id,p_workspace_id,p_project_id,v_preview.id,v_preview.digest,
      'queue-reflow:'||v_preview.id::text,(v_item->>'planRevision')::integer,p_now,v_eligible);
    v_moved := v_moved||jsonb_build_array(jsonb_build_object('id',v_post.id,'from',v_item->>'from','to',v_item->>'to'));
  end loop;
  if exists (select 1 from public.post_schedule_plans moved join public.post_schedule_plans other
      on other.account_id=moved.account_id and other.post_id<>moved.post_id and other.lifecycle<>'canceled'
      and abs(extract(epoch from (other.instant_utc-moved.instant_utc)))<1800
    where moved.post_id=any(v_eligible)) then raise exception 'schedule_slot_conflict'; end if;
  return jsonb_build_object('schedule',jsonb_build_object('rows',v_schedule.rows,'timeZone',v_schedule.time_zone,'revision',v_schedule.revision),'moved',v_moved);
end;
$$;

do $$
declare item record;
begin
  for item in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname like 'native_reply_%' loop
    execute format('alter function %s owner to postgres',item.signature);
    execute format('revoke all on function %s from public,anon,authenticated,service_role',item.signature);
  end loop;
end;
$$;
commit;
