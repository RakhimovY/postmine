create table public.composer_publish_previews (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null,
  workspace_id uuid not null,
  project_id uuid not null,
  turn_id uuid not null,
  draft_revision integer not null,
  media_revision integer not null,
  account_id uuid not null references public.social_accounts(id) on delete cascade,
  account_ref text not null,
  source_text text not null,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.composer_publish_previews enable row level security;
revoke all on public.composer_publish_previews from public,anon,authenticated;
grant all on public.composer_publish_previews to service_role;
create index composer_publish_preview_post on public.composer_publish_previews(post_id);
alter table public.post_targets add column dispatch_state jsonb;

create function public.preview_composer_publication(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_turn_id uuid,p_project_url text)
returns public.composer_publish_previews language plpgsql security definer set search_path = '' as $$
declare p public.posts%rowtype; a public.social_accounts%rowtype; t public.project_chat_turns%rowtype; v public.composer_publish_previews%rowtype; images jsonb; payload jsonb; draft_text text; candidate record; candidate_content jsonb;
begin
  select * into t from public.project_chat_turns where id=p_turn_id and user_id=p_user_id and project_id=p_project_id and workspace_id=p_workspace_id and role='assistant';
  if not found then raise exception 'post_not_found'; end if;
  perform public.ensure_composer_conversation(p_user_id,p_workspace_id,p_project_id,t.conversation_id);
  select * into p from public.posts where author_id=p_user_id and project_id=p_project_id and workspace_id=p_workspace_id
    and (id=t.post_id or (t.post_id is null and source_chat_turn_id=t.id)) for update;
  if not found then
    if exists(select 1 from public.post_image_refs where conversation_id=t.conversation_id) then raise exception 'image_snapshot_changed'; end if;
    for candidate in select id,content from public.project_chat_turns where user_id=p_user_id and workspace_id=p_workspace_id
      and project_id=p_project_id and conversation_id=t.conversation_id and role='assistant' order by created_at desc,id desc loop
      begin candidate_content:=candidate.content::jsonb;
      exception when invalid_text_representation then continue;
      end;
      if jsonb_typeof(candidate_content->'draftProposal')='object' and btrim(coalesce(candidate_content#>>'{draftProposal,content}',''))<>'' then
        if candidate.id<>t.id then raise exception 'draft_snapshot_changed'; end if;
        exit;
      end if;
    end loop;
    draft_text:=candidate_content#>>'{draftProposal,content}';
    if btrim(coalesce(draft_text,''))='' then raise exception 'post_not_found'; end if;
    insert into public.posts(author_id,workspace_id,project_id,conversation_id,source_chat_turn_id,source_text,content_hash,draft_revision)
      values(p_user_id,p_workspace_id,p_project_id,t.conversation_id,t.id,draft_text,t.draft_content_hash,coalesce(t.draft_revision,0)) returning * into p;
  end if;
  if p.source_chat_turn_id is distinct from p_turn_id then raise exception 'draft_snapshot_changed'; end if;
  if p.conversation_id is null or p.draft_revision is null then
    update public.posts set conversation_id=coalesce(conversation_id,t.conversation_id), draft_revision=coalesce(draft_revision,t.draft_revision,0)
      where id=p.id returning * into p;
  end if;
  if p.conversation_id is distinct from t.conversation_id then raise exception 'draft_snapshot_changed'; end if;
  update public.project_chat_turns set post_id=p.id where id=t.id and post_id is null;
  if not exists(select 1 from public.workspace_members where workspace_id=p_workspace_id and user_id=p_user_id) then raise exception 'post_not_found'; end if;
  select * into a from public.social_accounts where workspace_id=p_workspace_id and platform='x' and disconnected_at is null order by created_at limit 1;
  if not found then raise exception 'not_connected'; end if;
  if a.status='expired' then raise exception 'token_expired'; end if;
  if exists(select 1 from public.post_image_refs r join public.post_image_assets i on i.id=r.asset_id where r.post_id=p.id and (i.state<>'ready' or i.user_id<>p_user_id or i.workspace_id<>p_workspace_id or i.project_id<>p_project_id)) then raise exception 'image_not_ready'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('assetId',i.id,'sha256',i.sha256,'mime',i.mime,'bytes',i.byte_size,'alt',r.alt) order by r.ordinal),'[]'::jsonb)
    into images from public.post_image_refs r join public.post_image_assets i on i.id=r.asset_id where r.post_id=p.id;
  payload:=jsonb_build_object('segments',jsonb_build_array(p.source_text),'language',coalesce(nullif(a.language,''),'en'),'xLink',p_project_url,
    'privateMedia',jsonb_build_object('postId',p.id,'userId',p_user_id,'workspaceId',p_workspace_id,'projectId',p_project_id,'revision',p.media_revision,'images',images));
  if exists(select 1 from public.post_targets where post_id=p.id) then
    select pt.payload into payload from public.post_targets pt where pt.post_id=p.id order by pt.created_at limit 1;
    if payload is null then raise exception 'image_snapshot_changed'; end if;
  end if;
  delete from public.composer_publish_previews where post_id=p.id;
  insert into public.composer_publish_previews(post_id,user_id,workspace_id,project_id,turn_id,draft_revision,media_revision,account_id,account_ref,source_text,payload)
    values(p.id,p_user_id,p_workspace_id,p_project_id,p_turn_id,p.draft_revision,p.media_revision,a.id,a.account_ref,p.source_text,payload) returning * into v;
  return v;
end;
$$;
revoke all on function public.preview_composer_publication(uuid,uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.preview_composer_publication(uuid,uuid,uuid,uuid,text) to service_role;

create function public.claim_composer_publication(p_user_id uuid,p_workspace_id uuid,p_project_id uuid,p_turn_id uuid,p_preview_id uuid,p_account_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v public.composer_publish_previews%rowtype; p public.posts%rowtype; t public.post_targets%rowtype; image jsonb;
begin
  select * into v from public.composer_publish_previews where id=p_preview_id and user_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id and turn_id=p_turn_id;
  if not found then raise exception 'publish_preview_changed'; end if;
  select * into p from public.posts where id=v.post_id and author_id=p_user_id and workspace_id=p_workspace_id and project_id=p_project_id for update;
  if not found or p.source_chat_turn_id is distinct from p_turn_id or p.draft_revision is distinct from v.draft_revision or p.media_revision<>v.media_revision or v.account_id<>p_account_id then raise exception 'publish_preview_changed'; end if;
  if p.source_text is distinct from v.source_text or not exists(select 1 from public.composer_publish_previews where id=p_preview_id) then raise exception 'publish_preview_changed'; end if;
  perform 1 from public.social_accounts where id=p_account_id and workspace_id=p_workspace_id and account_ref=v.account_ref and disconnected_at is null and status<>'expired';
  if not found then raise exception 'not_connected'; end if;
  select * into t from public.post_targets where post_id=p.id limit 1;
  if found then return jsonb_build_object('target',to_jsonb(t),'claimed',false); end if;
  if p.status<>'draft' then raise exception 'publish_in_progress'; end if;
  for image in select value from jsonb_array_elements(v.payload->'privateMedia'->'images') loop
    perform 1 from public.post_image_assets a join public.post_image_refs r on r.asset_id=a.id
      where a.id=(image->>'assetId')::uuid and r.post_id=p.id and a.state='ready' and a.sha256=image->>'sha256'
        and a.user_id=p_user_id and a.project_id=p_project_id and a.workspace_id=p_workspace_id for update of a;
    if not found then raise exception 'image_not_ready'; end if;
  end loop;
  update public.posts set status='publishing',claimed_at=now() where id=p.id;
  insert into public.post_targets(post_id,platform,account_id,payload,status) values(p.id,'x',p_account_id,v.payload,'publishing') returning * into t;
  insert into public.post_image_plan_refs(target_id,asset_id) select t.id,(value->>'assetId')::uuid from jsonb_array_elements(v.payload->'privateMedia'->'images');
  return jsonb_build_object('target',to_jsonb(t),'claimed',true);
end;
$$;
revoke all on function public.claim_composer_publication(uuid,uuid,uuid,uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.claim_composer_publication(uuid,uuid,uuid,uuid,uuid,uuid) to service_role;

create function private.guard_image_publish_retry() returns trigger language plpgsql set search_path = '' as $$
begin
  if old.dispatch_state is not null and new.status='publishing' and old.status<>'publishing' then raise exception 'retry_target_not_eligible'; end if;
  if old.payload ? 'privateMedia' and new.payload is distinct from old.payload then raise exception 'publish_preview_changed'; end if;
  if old.payload ? 'privateMedia' and new.account_id is distinct from old.account_id and jsonb_array_length(coalesce(old.segment_state,'[]'::jsonb))>0
    and (select account_ref from public.social_accounts where id=old.account_id) is distinct from (select account_ref from public.social_accounts where id=new.account_id)
    then raise exception 'retry_target_not_eligible'; end if;
  return new;
end;
$$;
create trigger post_images_frozen_retry before update on public.post_targets for each row execute function private.guard_image_publish_retry();
revoke all on function private.guard_image_publish_retry() from public,anon,authenticated;

create or replace function public.claim_due_posts(p_now timestamptz) returns setof uuid
language plpgsql security definer set search_path = public as $$
declare
  v_stale constant interval := interval '10 minutes';
  rec record;
begin
  update post_targets t
     set status = 'failed',
         error_code = 'publish_outcome_unknown',
         error_message = 'The publication outcome is not confirmed. Do not resend this Post.'
   where t.status in ('publishing', 'queued')
     and t.dispatch_state is not null
     and t.updated_at < p_now - v_stale
     and exists (
       select 1 from posts p
        where p.id = t.post_id and p.status = 'publishing'
          and p.claimed_at < p_now - v_stale
     );

  update posts p
     set status = 'blocked'
   where p.status = 'scheduled'
     and p.scheduled_at <= p_now
     and not exists (
       select 1 from billing_account b
        where b.owner_id = (select owner_id from workspaces w where w.id = p.workspace_id)
          and (
            b.status in ('trialing','active')
            or (b.status = 'canceled' and b.current_period_end > p_now)
          )
     );

  for rec in
    select p.id
      from posts p
     where p.status = 'publishing'
       and p.claimed_at < p_now - v_stale
       and not exists (
         select 1 from post_targets t
          where t.post_id = p.id
            and t.status not in ('published','failed','skipped')
       )
  loop
    perform resolve_post_status(rec.id);
  end loop;

  for rec in
    select p.id
      from posts p
     where p.status = 'publishing'
       and p.claimed_at < p_now - v_stale
       and exists (
         select 1 from post_targets t
          where t.post_id = p.id
            and t.status not in ('published','failed','skipped')
       )
       and not exists (
         select 1 from billing_account b
          where b.owner_id = (select owner_id from workspaces w where w.id = p.workspace_id)
            and (
              b.status in ('trialing','active')
              or (b.status = 'canceled' and b.current_period_end > p_now)
            )
       )
  loop
    if post_partially_published(rec.id) then
      update post_targets
         set status = 'skipped', error_code = 'billing'
       where post_id = rec.id
         and status in ('queued','publishing');
      perform resolve_post_status(rec.id);
    else
      update post_targets
         set status = 'queued'
       where post_id = rec.id
         and status = 'publishing';
      update posts set status = 'blocked' where id = rec.id;
    end if;
  end loop;

  for rec in
    update posts p
       set status = 'publishing', claimed_at = p_now
     where p.id in (
       select cand.id
         from posts cand
         join workspaces w on w.id = cand.workspace_id
         join billing_account b on b.owner_id = w.owner_id
        where (
                (cand.status = 'scheduled' and cand.scheduled_at <= p_now)
                or (
                     cand.status = 'publishing'
                     and cand.claimed_at < p_now - v_stale
                     and exists (
                       select 1 from post_targets t
                        where t.post_id = cand.id
                          and t.status not in ('published','failed','skipped')
                     )
                   )
              )
          and (
                b.status in ('trialing','active')
                or (b.status = 'canceled' and b.current_period_end > p_now)
              )
        for update of cand skip locked
     )
    returning p.id
  loop
    update post_targets
       set status = 'queued'
     where post_id = rec.id
       and status = 'publishing'
       and updated_at < p_now - v_stale;
    return next rec.id;
  end loop;
  return;
end;
$$;
