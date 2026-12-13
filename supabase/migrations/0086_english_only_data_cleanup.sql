
alter table public.composer_turn_attachments
  add column source_snapshot jsonb;


create or replace function private.composer_source_card_from_donor(p_ref text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', donor.x_post_id,
    'platform', 'x',
    'authorName', donor.author_name,
    'authorHandle', donor.author_username,
    'avatarUrl', donor.author_avatar_url,
    'verified', coalesce(donor.author_verified, false),
    'publishedAt', donor.posted_at,
    'text', donor.post_text,
    'permalink', donor.post_url,
    'metrics', jsonb_build_object(
      'views', donor.metrics_snapshot->'impression_count',
      'likes', donor.metrics_snapshot->'like_count',
      'replies', donor.metrics_snapshot->'reply_count'
    )
  )
  from public.donor_post_pool donor
  where donor.x_post_id = p_ref
    and donor.post_text is not null;
$$;

create or replace function private.composer_source_card_from_opportunity(p_ref text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', coalesce(feed.source_external_id, feed.id::text),
    'platform', case
      when feed.platform = 'hackernews' then 'hn'
      when feed.platform in ('x', 'reddit', 'hn', 'threads') then feed.platform
      else 'x'
    end,
    'authorName', feed.author_name,
    'authorHandle', feed.source_thread->>'authorUsername',
    'avatarUrl', case when feed.platform = 'x' then feed.author_avatar_url else null end,
    'verified', case when feed.platform = 'x' then coalesce(feed.author_verified, false) else false end,
    'publishedAt', feed.source_thread->>'createdAt',
    'text', coalesce(
      nullif(btrim(feed.source_thread->>'snippet'), ''),
      nullif(btrim(donor.post_text), '')
    ),
    'permalink', feed.source_thread->>'url',
    'metrics', jsonb_build_object(
      'views', case when feed.platform = 'x' then feed.view_count else null end,
      'likes', feed.like_count,
      'replies', feed.reply_count
    )
  )
  from public.agents_feed feed
  left join public.donor_post_pool donor
    on donor.x_post_id = feed.source_external_id
  where feed.id::text = p_ref
    and feed.type = 'opportunity';
$$;

create or replace function private.expected_composer_source_snapshot(
  p_kind text,
  p_ref text
) returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select case p_kind
    when 'donor_post' then (
      select jsonb_build_object(
        'version', 1,
        'kind', 'donor_post',
        'ref', p_ref,
        'card', private.composer_source_card_from_donor(p_ref),
        'direction', donor.direction,
        'replyTarget', null
      )
      from public.donor_post_pool donor
      where donor.x_post_id = p_ref
        and private.composer_source_card_from_donor(p_ref) is not null
    )
    when 'opportunity' then (
      select jsonb_build_object(
        'version', 1,
        'kind', 'opportunity',
        'ref', p_ref,
        'card', private.composer_source_card_from_opportunity(p_ref),
        'founderDraft', feed.content,
        'replyTarget', jsonb_build_object(
          'url', nullif(btrim(feed.source_thread->>'url'), ''),
          'tweetId', case
            when coalesce(feed.source_external_id, '') ~ '^[0-9]{1,30}$'
              then feed.source_external_id
            when coalesce(feed.source_thread->>'url', '') ~ '/status/[0-9]{1,30}'
              then substring(feed.source_thread->>'url' from '/status/([0-9]{1,30})')
            else null
          end,
          'authorHandle', nullif(btrim(feed.source_thread->>'authorUsername'), ''),
          'authorName', nullif(btrim(feed.author_name), '')
        )
      )
      from public.agents_feed feed
      where feed.id::text = p_ref
        and feed.type = 'opportunity'
        and private.composer_source_card_from_opportunity(p_ref) is not null
    )
    else null
  end;
$$;

create or replace function private.valid_composer_source_card(p_card jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_card) = 'object'
    and (select array_agg(key order by key) from jsonb_object_keys(p_card) key) = array[
      'authorHandle', 'authorName', 'avatarUrl', 'id', 'metrics',
      'permalink', 'platform', 'publishedAt', 'text', 'verified'
    ]::text[]
    and jsonb_typeof(p_card->'id') = 'string'
    and p_card->>'platform' in ('x', 'reddit', 'hn', 'threads')
    and jsonb_typeof(p_card->'text') = 'string'
    and jsonb_typeof(p_card->'verified') = 'boolean'
    and (p_card->'authorName' = 'null'::jsonb or jsonb_typeof(p_card->'authorName') = 'string')
    and (p_card->'authorHandle' = 'null'::jsonb or jsonb_typeof(p_card->'authorHandle') = 'string')
    and (p_card->'avatarUrl' = 'null'::jsonb or jsonb_typeof(p_card->'avatarUrl') = 'string')
    and (p_card->'publishedAt' = 'null'::jsonb or jsonb_typeof(p_card->'publishedAt') = 'string')
    and (p_card->'permalink' = 'null'::jsonb or jsonb_typeof(p_card->'permalink') = 'string')
    and jsonb_typeof(p_card->'metrics') = 'object'
    and not exists (
      select 1 from jsonb_object_keys(p_card->'metrics') metric
      where metric not in ('views', 'likes', 'replies')
    )
    and not exists (
      select 1 from jsonb_each(p_card->'metrics') metric
      where metric.value <> 'null'::jsonb and jsonb_typeof(metric.value) <> 'number'
    ),
    false
  );
$$;

create or replace function private.valid_composer_reply_target(p_target jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    jsonb_typeof(p_target) = 'object'
    and (select array_agg(key order by key) from jsonb_object_keys(p_target) key)
      = array['authorHandle', 'authorName', 'tweetId', 'url']::text[]
    and not exists (
      select 1 from jsonb_each(p_target) entry
      where entry.value <> 'null'::jsonb and jsonb_typeof(entry.value) <> 'string'
    ),
    false
  );
$$;

create or replace function private.valid_composer_source_snapshot(
  p_snapshot jsonb,
  p_kind text,
  p_ref text
) returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_kind not in ('donor_post', 'opportunity') then p_snapshot is null
    when p_snapshot is null then true
    when jsonb_typeof(p_snapshot) <> 'object'
      or p_snapshot->>'kind' <> p_kind
      or p_snapshot->>'ref' <> p_ref
      or p_snapshot->'version' <> '1'::jsonb
      or not private.valid_composer_source_card(p_snapshot->'card')
      then false
    when p_kind = 'donor_post' then
      (select array_agg(key order by key) from jsonb_object_keys(p_snapshot) key)
        = array['card', 'direction', 'kind', 'ref', 'replyTarget', 'version']::text[]
      and p_snapshot->>'direction' in (
        'build_in_public', 'audience_pains', 'expertise',
        'product', 'cases_results', 'trends_opinions'
      )
      and p_snapshot->'replyTarget' = 'null'::jsonb
    when p_kind = 'opportunity' then
      (select array_agg(key order by key) from jsonb_object_keys(p_snapshot) key)
        = array['card', 'founderDraft', 'kind', 'ref', 'replyTarget', 'version']::text[]
      and (p_snapshot->'founderDraft' = 'null'::jsonb or jsonb_typeof(p_snapshot->'founderDraft') = 'string')
      and private.valid_composer_reply_target(p_snapshot->'replyTarget')
    else false
  end;
$$;

alter table public.composer_turn_attachments
  add constraint composer_turn_attachments_source_snapshot_check
  check (private.valid_composer_source_snapshot(source_snapshot, kind, ref));

create or replace function private.populate_composer_source_snapshot()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
    and old.source_snapshot is not null
    and new.source_snapshot is distinct from old.source_snapshot
  then
    raise exception 'composer_source_snapshot_immutable';
  end if;

  if new.kind in ('donor_post', 'opportunity') and new.source_snapshot is null then
    new.source_snapshot := private.expected_composer_source_snapshot(new.kind, new.ref);
    if new.source_snapshot is null then
      raise exception 'composer_source_snapshot_unavailable';
    end if;
  elsif new.kind not in ('donor_post', 'opportunity') and new.source_snapshot is not null then
    raise exception 'composer_source_snapshot_kind_mismatch';
  end if;

  return new;
end;
$$;

create trigger composer_turn_attachments_source_snapshot
before insert or update of source_snapshot on public.composer_turn_attachments
for each row execute function private.populate_composer_source_snapshot();


create or replace function private.remove_donor_from_id_map(p_map jsonb, p_ref text)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(entry.key, coalesce((
    select jsonb_agg(item.value order by item.ordinality)
    from jsonb_array_elements_text(entry.value) with ordinality item(value, ordinality)
    where item.value <> p_ref
  ), '[]'::jsonb) order by entry.key), '{}'::jsonb)
  from jsonb_each(p_map) entry;
$$;

create or replace function private.delete_composer_source_guarded(
  p_kind text,
  p_ref text,
  p_workspace_id uuid default null,
  p_project_id uuid default null
) returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted bigint := 0;
  v_attachment public.composer_turn_attachments%rowtype;
begin
  if p_kind not in ('donor_post', 'opportunity') then
    raise exception 'invalid_composer_source_kind';
  end if;
  if p_kind = 'donor_post' and (p_ref is null or p_ref !~ '^[0-9]{1,30}$') then
    raise exception 'invalid_x_post_id';
  end if;
  if p_kind = 'opportunity' and (
    p_ref is null
    or p_ref !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ) then
    raise exception 'invalid_opportunity_id';
  end if;

  if p_kind = 'donor_post' then
    perform 1 from public.donor_post_pool donor
      where donor.x_post_id = p_ref for update;
    for v_attachment in
      select attachment.*
      from public.composer_turn_attachments attachment
      where (attachment.kind = 'donor_post' and attachment.ref = p_ref)
        or (
          attachment.kind = 'opportunity'
          and exists (
            select 1 from public.agents_feed feed
            where feed.id::text = attachment.ref
              and feed.type = 'opportunity'
              and feed.source_external_id = p_ref
          )
        )
      for update
    loop
      if v_attachment.source_snapshot is null
        or not private.valid_composer_source_snapshot(
          v_attachment.source_snapshot,
          v_attachment.kind,
          v_attachment.ref
        )
      then
        raise exception 'composer_source_snapshot_required';
      end if;
    end loop;

    update public.donor_rotation_state state
       set current_batch = private.remove_donor_from_id_map(state.current_batch, p_ref),
           seen_by_direction = private.remove_donor_from_id_map(state.seen_by_direction, p_ref),
           updated_at = clock_timestamp()
     where jsonb_path_exists(
             state.current_batch,
             '$.*[*] ? (@ == $ref)',
             jsonb_build_object('ref', to_jsonb(p_ref))
           )
        or jsonb_path_exists(
             state.seen_by_direction,
             '$.*[*] ? (@ == $ref)',
             jsonb_build_object('ref', to_jsonb(p_ref))
           );

    delete from public.donor_post_pool donor where donor.x_post_id = p_ref;
    get diagnostics v_deleted = row_count;
    return v_deleted;
  end if;

  if p_workspace_id is null or p_project_id is null then
    raise exception 'opportunity_source_owner_required';
  end if;

  perform 1 from public.agents_feed feed
   where feed.id::text = p_ref
     and feed.workspace_id = p_workspace_id
     and feed.project_id = p_project_id
     and feed.type = 'opportunity'
   for update;

  for v_attachment in
    select attachment.*
    from public.composer_turn_attachments attachment
    where attachment.kind = 'opportunity'
      and attachment.ref = p_ref
    for update
  loop
    if v_attachment.source_snapshot is null
      or not private.valid_composer_source_snapshot(
        v_attachment.source_snapshot,
        v_attachment.kind,
        v_attachment.ref
      )
    then
      raise exception 'composer_source_snapshot_required';
    end if;
  end loop;

  delete from public.opportunity_active_items active
   where active.workspace_id = p_workspace_id
     and active.project_id = p_project_id
     and active.item_id::text = p_ref;

  delete from public.agents_feed feed
   where feed.id::text = p_ref
     and feed.workspace_id = p_workspace_id
     and feed.project_id = p_project_id
     and feed.type = 'opportunity';
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

create or replace function public.delete_project_opportunities_guarded(
  p_workspace_id uuid,
  p_project_id uuid
) returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ref text;
  v_deleted bigint := 0;
begin
  for v_ref in
    select feed.id::text
    from public.agents_feed feed
    where feed.workspace_id = p_workspace_id
      and feed.project_id = p_project_id
      and feed.type = 'opportunity'
    order by feed.id
  loop
    v_deleted := v_deleted + private.delete_composer_source_guarded(
      'opportunity', v_ref, p_workspace_id, p_project_id
    );
  end loop;
  return v_deleted;
end;
$$;

revoke all on function public.delete_project_opportunities_guarded(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.delete_project_opportunities_guarded(uuid, uuid)
  to service_role;
create or replace function public.delete_donor_post_by_x_id(p_x_post_id text)
returns table(attachment_refs_deleted bigint, pool_rows_deleted bigint)
language sql
security definer
set search_path = ''
as $$
  select 0::bigint, private.delete_composer_source_guarded('donor_post', p_x_post_id);
$$;

revoke all on function public.delete_donor_post_by_x_id(text) from public, anon, authenticated;
grant execute on function public.delete_donor_post_by_x_id(text) to service_role;

create or replace function private.english_cleanup_sha256(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(convert_to(coalesce(p_value, ''), 'UTF8'), 'sha256'), 'hex');
$$;


create or replace function private.english_cleanup_jsonb_sha256(p_value jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select private.english_cleanup_sha256(coalesce(p_value, 'null'::jsonb)::text);
$$;

create or replace function private.english_cleanup_digest_scopes(p_target_attachment_ids jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'attachmentIdentitySha256', private.english_cleanup_jsonb_sha256(coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', attachment.id,
        'turnId', attachment.turn_id,
        'projectId', attachment.project_id,
        'workspaceId', attachment.workspace_id,
        'userId', attachment.user_id,
        'kind', attachment.kind,
        'ref', attachment.ref,
        'ordinal', attachment.ordinal
      ) order by attachment.id)
      from public.composer_turn_attachments attachment
    ), '[]'::jsonb)),
    'currentSnapshotSha256', private.english_cleanup_jsonb_sha256(coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', attachment.id,
        'sourceSnapshot', attachment.source_snapshot
      ) order by attachment.id)
      from public.composer_turn_attachments attachment
      where exists (
        select 1
        from jsonb_array_elements_text(p_target_attachment_ids) target(id)
        where target.id = attachment.id::text
      )
    ), '[]'::jsonb)),
    'nonTargetFullRowSha256', private.english_cleanup_jsonb_sha256(coalesce((
      select jsonb_agg(to_jsonb(attachment) order by attachment.id)
      from public.composer_turn_attachments attachment
      where not exists (
        select 1
        from jsonb_array_elements_text(p_target_attachment_ids) target(id)
        where target.id = attachment.id::text
      )
    ), '[]'::jsonb)),
    'targetFullRowMinusSnapshotSha256', private.english_cleanup_jsonb_sha256(coalesce((
      select jsonb_agg(to_jsonb(attachment) - 'source_snapshot' order by attachment.id)
      from public.composer_turn_attachments attachment
      where exists (
        select 1
        from jsonb_array_elements_text(p_target_attachment_ids) target(id)
        where target.id = attachment.id::text
      )
    ), '[]'::jsonb)),
    'projectChatTurnsFullRowSha256', private.english_cleanup_jsonb_sha256(coalesce((
      select jsonb_agg(to_jsonb(turn_row) order by turn_row.id)
      from public.project_chat_turns turn_row
    ), '[]'::jsonb))
  );
$$;

create or replace function private.english_cleanup_user_content_evidence()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'projectFacts', jsonb_build_object(
      'ids', coalesce((select jsonb_agg(to_jsonb(fact.id::text) order by fact.id) from public.project_facts fact), '[]'::jsonb),
      'count', (select count(*) from public.project_facts),
      'sha256', private.english_cleanup_jsonb_sha256(coalesce((
        select jsonb_agg(to_jsonb(fact) order by fact.id) from public.project_facts fact
      ), '[]'::jsonb))
    ),
    'posts', jsonb_build_object(
      'ids', coalesce((select jsonb_agg(to_jsonb(post_row.id::text) order by post_row.id) from public.posts post_row), '[]'::jsonb),
      'count', (select count(*) from public.posts),
      'sha256', private.english_cleanup_jsonb_sha256(coalesce((
        select jsonb_agg(to_jsonb(post_row) order by post_row.id) from public.posts post_row
      ), '[]'::jsonb))
    ),
    'postTargets', jsonb_build_object(
      'ids', coalesce((select jsonb_agg(to_jsonb(target.id::text) order by target.id) from public.post_targets target), '[]'::jsonb),
      'count', (select count(*) from public.post_targets),
      'sha256', private.english_cleanup_jsonb_sha256(coalesce((
        select jsonb_agg(to_jsonb(target) order by target.id) from public.post_targets target
      ), '[]'::jsonb))
    ),
    'canonicalPublications', jsonb_build_object(
      'ids', coalesce((select jsonb_agg(to_jsonb(publication.id::text) order by publication.id) from public.canonical_publications publication), '[]'::jsonb),
      'count', (select count(*) from public.canonical_publications),
      'sha256', private.english_cleanup_jsonb_sha256(coalesce((
        select jsonb_agg(to_jsonb(publication) order by publication.id) from public.canonical_publications publication
      ), '[]'::jsonb))
    )
  );
$$;

create or replace function private.english_cleanup_visible_projection(p_known_english_ids jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with known as (
    select value id
    from jsonb_array_elements_text(p_known_english_ids)
  ), cards as (
    select feed.id, feed.platform
    from public.agents_feed feed
    join known on known.id = feed.id::text
    where feed.type = 'opportunity'
  ), active_rows as (
    select active.workspace_id, active.project_id, active.source, active.item_id, active.position
    from public.opportunity_active_items active
    join cards on cards.id = active.item_id
  )
  select jsonb_build_object(
    'cardIds', coalesce((
      select jsonb_agg(to_jsonb(cards.id::text) order by cards.id) from cards
    ), '[]'::jsonb),
    'activeItems', coalesce((
      select jsonb_agg(jsonb_build_object(
        'workspaceId', active_rows.workspace_id,
        'projectId', active_rows.project_id,
        'source', active_rows.source,
        'itemId', active_rows.item_id,
        'position', active_rows.position
      ) order by active_rows.workspace_id, active_rows.project_id, active_rows.source, active_rows.position, active_rows.item_id)
      from active_rows
    ), '[]'::jsonb),
    'activeTotal', (select count(*) from active_rows),
    'perSourceCounts', coalesce((
      select jsonb_object_agg(source_counts.source, source_counts.total order by source_counts.source)
      from (
        select active_rows.source, count(*) total
        from active_rows
        group by active_rows.source
      ) source_counts
    ), '{}'::jsonb)
  );
$$;

create or replace function public.english_only_cleanup_census()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'version', 1,
    'opportunities', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', feed.id,
        'workspaceId', feed.workspace_id,
        'projectId', feed.project_id,
        'publicText', coalesce(
          nullif(btrim(feed.source_thread->>'snippet'), ''),
          nullif(btrim(donor.post_text), ''),
          ''
        ),
        'textSha256', private.english_cleanup_sha256(coalesce(
          nullif(btrim(feed.source_thread->>'snippet'), ''),
          nullif(btrim(donor.post_text), ''),
          ''
        ))
      ) order by feed.id)
      from public.agents_feed feed
      left join public.donor_post_pool donor
        on donor.x_post_id = feed.source_external_id
      where feed.type = 'opportunity'
    ), '[]'::jsonb),
    'donors', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', donor.x_post_id,
        'publicText', coalesce(donor.post_text, ''),
        'textSha256', private.english_cleanup_sha256(coalesce(donor.post_text, ''))
      ) order by donor.x_post_id)
      from public.donor_post_pool donor
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.english_only_cleanup_census()
  from public, anon, authenticated;
grant execute on function public.english_only_cleanup_census()
  to service_role;

create or replace function public.prepare_english_only_cleanup_manifest(
  p_environment text,
  p_classifier_sha256 text,
  p_opportunity_classifications jsonb,
  p_donor_classifications jsonb
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_environment not in ('local', 'preview')
    or coalesce(p_classifier_sha256, '') !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(p_opportunity_classifications) <> 'array'
    or jsonb_typeof(p_donor_classifications) <> 'array'
  then
    raise exception 'english_cleanup_invalid_classification_census';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_opportunity_classifications) row
    where row->>'classification' not in ('knownEnglish', 'knownNonEnglish', 'unknown')
      or coalesce(row->>'id', '') = ''
  ) or exists (
    select 1
    from jsonb_array_elements(p_donor_classifications) row
    where row->>'classification' not in ('knownEnglish', 'knownNonEnglish', 'unknown')
      or coalesce(row->>'id', '') = ''
  ) then
    raise exception 'english_cleanup_invalid_classification_census';
  end if;

  if (select count(*) from public.agents_feed where type = 'opportunity')
      <> jsonb_array_length(p_opportunity_classifications)
    or (select count(distinct row->>'id') from jsonb_array_elements(p_opportunity_classifications) row)
      <> jsonb_array_length(p_opportunity_classifications)
    or exists (
      select 1
      from public.agents_feed feed
      where feed.type = 'opportunity'
        and not exists (
          select 1
          from jsonb_array_elements(p_opportunity_classifications) row
          where row->>'id' = feed.id::text
        )
    )
  then
    raise exception 'english_cleanup_opportunity_census_changed';
  end if;

  if (select count(*) from public.donor_post_pool)
      <> jsonb_array_length(p_donor_classifications)
    or (select count(distinct row->>'id') from jsonb_array_elements(p_donor_classifications) row)
      <> jsonb_array_length(p_donor_classifications)
    or exists (
      select 1
      from public.donor_post_pool donor
      where not exists (
        select 1
        from jsonb_array_elements(p_donor_classifications) row
        where row->>'id' = donor.x_post_id
      )
    )
  then
    raise exception 'english_cleanup_donor_census_changed';
  end if;

  with opportunity_classifications as (
    select row->>'id' id, row->>'classification' classification
    from jsonb_array_elements(p_opportunity_classifications) row
  ), donor_classifications as (
    select row->>'id' id, row->>'classification' classification
    from jsonb_array_elements(p_donor_classifications) row
  ), opportunities as (
    select feed.id, feed.workspace_id, feed.project_id, classification.classification,
      private.english_cleanup_sha256(coalesce(
        nullif(btrim(feed.source_thread->>'snippet'), ''),
        nullif(btrim(donor.post_text), ''),
        ''
      )) text_sha256,
      private.english_cleanup_jsonb_sha256(to_jsonb(feed)) row_sha256
    from public.agents_feed feed
    join opportunity_classifications classification on classification.id = feed.id::text
    left join public.donor_post_pool donor on donor.x_post_id = feed.source_external_id
    where feed.type = 'opportunity'
  ), donors as (
    select donor.x_post_id, classification.classification,
      private.english_cleanup_sha256(coalesce(donor.post_text, '')) text_sha256,
      private.english_cleanup_jsonb_sha256(
        to_jsonb(donor) - array['eligible', 'deactivated_at']
      ) stable_row_sha256
    from public.donor_post_pool donor
    join donor_classifications classification on classification.id = donor.x_post_id
  ), attachment_rows as (
    select attachment.*,
      feed.source_external_id logical_donor_ref,
      private.expected_composer_source_snapshot(attachment.kind, attachment.ref) expected_snapshot,
      (
        coalesce(direct_opportunity.classification = 'knownNonEnglish', false)
        or coalesce(direct_donor.classification = 'knownNonEnglish', false)
        or coalesce(logical_donor.classification = 'knownNonEnglish', false)
      ) is_target
    from public.composer_turn_attachments attachment
    left join public.agents_feed feed
      on attachment.kind = 'opportunity'
      and feed.id::text = attachment.ref
      and feed.type = 'opportunity'
    left join opportunity_classifications direct_opportunity
      on attachment.kind = 'opportunity'
      and direct_opportunity.id = attachment.ref
    left join donor_classifications direct_donor
      on attachment.kind = 'donor_post'
      and direct_donor.id = attachment.ref
    left join donor_classifications logical_donor
      on attachment.kind = 'opportunity'
      and logical_donor.id = feed.source_external_id
  ), target_ids as (
    select coalesce(jsonb_agg(to_jsonb(attachment_rows.id::text) order by attachment_rows.id), '[]'::jsonb) ids
    from attachment_rows
    where attachment_rows.is_target
  ), known_english_ids as (
    select coalesce(jsonb_agg(to_jsonb(opportunities.id::text) order by opportunities.id), '[]'::jsonb) ids
    from opportunities
    where opportunities.classification = 'knownEnglish'
  ), expected_after as (
    select private.english_cleanup_jsonb_sha256(coalesce(jsonb_agg(jsonb_build_object(
      'id', attachment_rows.id,
      'sourceSnapshot', attachment_rows.expected_snapshot
    ) order by attachment_rows.id), '[]'::jsonb)) sha256
    from attachment_rows
    where attachment_rows.is_target
  )
  select jsonb_build_object(
    'version', 1,
    'environment', p_environment,
    'classifierSha256', p_classifier_sha256,
    'opportunities', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', opportunities.id,
        'workspaceId', opportunities.workspace_id,
        'projectId', opportunities.project_id,
        'textSha256', opportunities.text_sha256,
        'classification', opportunities.classification
      ) order by opportunities.id)
      from opportunities
    ), '[]'::jsonb),
    'donors', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', donors.x_post_id,
        'textSha256', donors.text_sha256,
        'classification', donors.classification
      ) order by donors.x_post_id)
      from donors
    ), '[]'::jsonb),
    'deletionSets', jsonb_build_object(
      'opportunityIds', coalesce((
        select jsonb_agg(to_jsonb(opportunities.id::text) order by opportunities.id)
        from opportunities where opportunities.classification = 'knownNonEnglish'
      ), '[]'::jsonb),
      'donorIds', coalesce((
        select jsonb_agg(to_jsonb(donors.x_post_id) order by donors.x_post_id)
        from donors where donors.classification = 'knownNonEnglish'
      ), '[]'::jsonb)
    ),
    'quarantine', jsonb_build_object(
      'opportunities', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', opportunities.id,
          'rowSha256', opportunities.row_sha256
        ) order by opportunities.id)
        from opportunities where opportunities.classification = 'unknown'
      ), '[]'::jsonb),
      'donors', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', donors.x_post_id,
          'stableRowSha256', donors.stable_row_sha256
        ) order by donors.x_post_id)
        from donors where donors.classification = 'unknown'
      ), '[]'::jsonb),
      'activeReferences', coalesce((
        select jsonb_agg(to_jsonb(active) order by active.workspace_id, active.project_id, active.source, active.position, active.item_id)
        from public.opportunity_active_items active
        join opportunities on opportunities.id = active.item_id
        where opportunities.classification = 'unknown'
      ), '[]'::jsonb),
      'rotationReferences', coalesce((
        select jsonb_agg(to_jsonb(state) order by state.user_id)
        from public.donor_rotation_state state
        where exists (
          select 1
          from donors
          where donors.classification = 'unknown'
            and (
              jsonb_path_exists(state.current_batch, '$.*[*] ? (@ == $ref)', jsonb_build_object('ref', to_jsonb(donors.x_post_id)))
              or jsonb_path_exists(state.seen_by_direction, '$.*[*] ? (@ == $ref)', jsonb_build_object('ref', to_jsonb(donors.x_post_id)))
            )
        )
      ), '[]'::jsonb)
    ),
    'attachments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', attachment_rows.id,
        'turnId', attachment_rows.turn_id,
        'projectId', attachment_rows.project_id,
        'workspaceId', attachment_rows.workspace_id,
        'userId', attachment_rows.user_id,
        'kind', attachment_rows.kind,
        'ref', attachment_rows.ref,
        'ordinal', attachment_rows.ordinal,
        'logicalDonorRef', attachment_rows.logical_donor_ref,
        'currentSnapshot', attachment_rows.source_snapshot,
        'currentSnapshotSha256', private.english_cleanup_jsonb_sha256(attachment_rows.source_snapshot),
        'expectedSnapshot', attachment_rows.expected_snapshot,
        'expectedSnapshotSha256', private.english_cleanup_jsonb_sha256(attachment_rows.expected_snapshot),
        'target', attachment_rows.is_target
      ) order by attachment_rows.id)
      from attachment_rows
      where attachment_rows.kind in ('donor_post', 'opportunity')
    ), '[]'::jsonb),
    'digestScopes', private.english_cleanup_digest_scopes((select ids from target_ids))
      || jsonb_build_object('expectedAfterSha256', (select sha256 from expected_after)),
    'visibleProjection', private.english_cleanup_visible_projection((select ids from known_english_ids)),
    'userContent', private.english_cleanup_user_content_evidence(),
    'activeFindRunCount', (select count(*) from public.opportunity_find_runs run where run.status = 'active')
  )
  into v_result;

  return v_result;
end;
$$;

revoke all on function public.prepare_english_only_cleanup_manifest(text, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.prepare_english_only_cleanup_manifest(text, text, jsonb, jsonb)
  to service_role;

create or replace function public.execute_english_only_cleanup(p_manifest jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row jsonb;
  v_ref text;
  v_deleted_opportunities bigint := 0;
  v_deleted_donors bigint := 0;
  v_target_ids jsonb;
  v_opportunity_classifications jsonb;
  v_donor_classifications jsonb;
  v_current_manifest jsonb;
  v_after_scopes jsonb;
begin
  if jsonb_typeof(p_manifest) <> 'object'
    or p_manifest->'version' <> '1'::jsonb
    or p_manifest->>'environment' not in ('local', 'preview')
    or coalesce(p_manifest->>'classifierSha256', '') !~ '^[0-9a-f]{64}$'
    or jsonb_typeof(p_manifest->'opportunities') <> 'array'
    or jsonb_typeof(p_manifest->'donors') <> 'array'
    or jsonb_typeof(p_manifest->'attachments') <> 'array'
    or jsonb_typeof(p_manifest->'digestScopes') <> 'object'
  then
    raise exception 'english_cleanup_invalid_manifest';
  end if;

  lock table public.opportunity_find_runs in share row exclusive mode;
  lock table public.composer_turn_attachments in share row exclusive mode;
  lock table public.project_chat_turns in share row exclusive mode;
  lock table public.opportunity_active_items in share row exclusive mode;
  lock table public.donor_rotation_state in share row exclusive mode;
  lock table public.agents_feed in share row exclusive mode;
  lock table public.donor_post_pool in share row exclusive mode;
  lock table public.project_facts in share row exclusive mode;
  lock table public.posts in share row exclusive mode;
  lock table public.post_targets in share row exclusive mode;
  lock table public.canonical_publications in share row exclusive mode;

  if exists (select 1 from public.opportunity_find_runs run where run.status = 'active') then
    raise exception 'english_cleanup_find_in_progress';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', row->>'id',
    'classification', row->>'classification'
  ) order by row->>'id'), '[]'::jsonb)
  into v_opportunity_classifications
  from jsonb_array_elements(p_manifest->'opportunities') row;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', row->>'id',
    'classification', row->>'classification'
  ) order by row->>'id'), '[]'::jsonb)
  into v_donor_classifications
  from jsonb_array_elements(p_manifest->'donors') row;

  v_current_manifest := public.prepare_english_only_cleanup_manifest(
    p_manifest->>'environment',
    p_manifest->>'classifierSha256',
    v_opportunity_classifications,
    v_donor_classifications
  );
  if v_current_manifest is distinct from p_manifest then
    raise exception 'english_cleanup_census_changed';
  end if;

  select coalesce(jsonb_agg(row->'id' order by row->>'id'), '[]'::jsonb)
  into v_target_ids
  from jsonb_array_elements(p_manifest->'attachments') row
  where row->'target' = 'true'::jsonb;

  for v_row in
    select value
    from jsonb_array_elements(p_manifest->'attachments')
    where value->'target' = 'true'::jsonb
    order by value->>'id'
  loop
    if v_row->'expectedSnapshot' is null
      or v_row->'expectedSnapshot' = 'null'::jsonb
      or not private.valid_composer_source_snapshot(
        v_row->'expectedSnapshot',
        v_row->>'kind',
        v_row->>'ref'
      )
    then
      raise exception 'english_cleanup_snapshot_unavailable';
    end if;

    update public.composer_turn_attachments attachment
       set source_snapshot = v_row->'expectedSnapshot'
     where attachment.id::text = v_row->>'id'
       and attachment.source_snapshot is null;

    if not exists (
      select 1
      from public.composer_turn_attachments attachment
      where attachment.id::text = v_row->>'id'
        and attachment.source_snapshot = v_row->'expectedSnapshot'
        and private.valid_composer_source_snapshot(
          attachment.source_snapshot,
          attachment.kind,
          attachment.ref
        )
    ) then
      raise exception 'english_cleanup_snapshot_after_digest_changed';
    end if;
  end loop;

  delete from public.opportunity_active_items active
  using jsonb_array_elements(p_manifest->'opportunities') item
  where item->>'classification' in ('knownNonEnglish', 'unknown')
    and active.item_id::text = item->>'id';

  for v_row in
    select value
    from jsonb_array_elements(p_manifest->'opportunities')
    where value->>'classification' = 'knownNonEnglish'
    order by value->>'id'
  loop
    v_deleted_opportunities := v_deleted_opportunities
      + private.delete_composer_source_guarded(
          'opportunity',
          v_row->>'id',
          (v_row->>'workspaceId')::uuid,
          (v_row->>'projectId')::uuid
        );
  end loop;

  for v_row in
    select value
    from jsonb_array_elements(p_manifest->'donors')
    where value->>'classification' in ('knownNonEnglish', 'unknown')
    order by value->>'id'
  loop
    v_ref := v_row->>'id';
    update public.donor_rotation_state state
       set current_batch = private.remove_donor_from_id_map(state.current_batch, v_ref),
           seen_by_direction = private.remove_donor_from_id_map(state.seen_by_direction, v_ref),
           updated_at = clock_timestamp()
     where jsonb_path_exists(
             state.current_batch,
             '$.*[*] ? (@ == $ref)',
             jsonb_build_object('ref', to_jsonb(v_ref))
           )
        or jsonb_path_exists(
             state.seen_by_direction,
             '$.*[*] ? (@ == $ref)',
             jsonb_build_object('ref', to_jsonb(v_ref))
           );
    if v_row->>'classification' = 'unknown' then
      update public.donor_post_pool donor
         set eligible = false,
             deactivated_at = coalesce(donor.deactivated_at, clock_timestamp())
       where donor.x_post_id = v_ref;
    else
      v_deleted_donors := v_deleted_donors
        + private.delete_composer_source_guarded('donor_post', v_ref);
    end if;
  end loop;

  if v_deleted_opportunities <> jsonb_array_length(p_manifest#>'{deletionSets,opportunityIds}')
    or v_deleted_donors <> jsonb_array_length(p_manifest#>'{deletionSets,donorIds}')
  then
    raise exception 'english_cleanup_delete_count_changed';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_manifest#>'{quarantine,opportunities}') item
    left join public.agents_feed feed on feed.id::text = item->>'id'
    where feed.id is null
      or private.english_cleanup_jsonb_sha256(to_jsonb(feed)) <> item->>'rowSha256'
  ) or exists (
    select 1
    from jsonb_array_elements(p_manifest#>'{quarantine,donors}') item
    left join public.donor_post_pool donor on donor.x_post_id = item->>'id'
    where donor.x_post_id is null
      or donor.eligible
      or donor.deactivated_at is null
      or private.english_cleanup_jsonb_sha256(
        to_jsonb(donor) - array['eligible', 'deactivated_at']
      ) <> item->>'stableRowSha256'
  ) then
    raise exception 'english_cleanup_quarantine_changed';
  end if;

  if exists (
    select 1
    from public.opportunity_active_items active
    join jsonb_array_elements(p_manifest->'opportunities') item
      on item->>'id' = active.item_id::text
    where item->>'classification' in ('knownNonEnglish', 'unknown')
  ) or exists (
    select 1
    from public.donor_rotation_state state
    join jsonb_array_elements(p_manifest->'donors') item
      on item->>'classification' in ('knownNonEnglish', 'unknown')
    where jsonb_path_exists(
            state.current_batch,
            '$.*[*] ? (@ == $ref)',
            jsonb_build_object('ref', item->'id')
          )
       or jsonb_path_exists(
            state.seen_by_direction,
            '$.*[*] ? (@ == $ref)',
            jsonb_build_object('ref', item->'id')
          )
  ) then
    raise exception 'english_cleanup_quarantine_reference_survived';
  end if;

  v_after_scopes := private.english_cleanup_digest_scopes(v_target_ids);
  if v_after_scopes->>'attachmentIdentitySha256'
      <> p_manifest#>>'{digestScopes,attachmentIdentitySha256}'
    or v_after_scopes->>'currentSnapshotSha256'
      <> p_manifest#>>'{digestScopes,expectedAfterSha256}'
    or v_after_scopes->>'nonTargetFullRowSha256'
      <> p_manifest#>>'{digestScopes,nonTargetFullRowSha256}'
    or v_after_scopes->>'targetFullRowMinusSnapshotSha256'
      <> p_manifest#>>'{digestScopes,targetFullRowMinusSnapshotSha256}'
    or v_after_scopes->>'projectChatTurnsFullRowSha256'
      <> p_manifest#>>'{digestScopes,projectChatTurnsFullRowSha256}'
  then
    raise exception 'english_cleanup_precommit_digest_changed';
  end if;

  if private.english_cleanup_user_content_evidence() is distinct from p_manifest->'userContent'
  then
    raise exception 'english_cleanup_user_content_changed';
  end if;

  if private.english_cleanup_visible_projection(coalesce((
      select jsonb_agg(row->'id' order by row->>'id')
      from jsonb_array_elements(p_manifest->'opportunities') row
      where row->>'classification' = 'knownEnglish'
    ), '[]'::jsonb)) is distinct from p_manifest->'visibleProjection'
  then
    raise exception 'english_cleanup_visible_projection_changed';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_manifest->'attachments') item
    join public.composer_turn_attachments attachment
      on attachment.id::text = item->>'id'
    where item->'target' = 'true'::jsonb
      and (
        attachment.source_snapshot is null
        or not private.valid_composer_source_snapshot(
          attachment.source_snapshot,
          attachment.kind,
          attachment.ref
        )
      )
  ) then
    raise exception 'english_cleanup_reference_safety_changed';
  end if;

  return jsonb_build_object(
    'outcome', 'committed',
    'classifierSha256', p_manifest->>'classifierSha256',
    'deletedOpportunities', v_deleted_opportunities,
    'deletedDonors', v_deleted_donors,
    'retainedUnknownOpportunities', jsonb_array_length(p_manifest#>'{quarantine,opportunities}'),
    'retainedUnknownDonors', jsonb_array_length(p_manifest#>'{quarantine,donors}'),
    'attachmentCount', (
      select count(*) from public.composer_turn_attachments
    ),
    'digestScopes', v_after_scopes
  );
end;
$$;

revoke all on function public.execute_english_only_cleanup(jsonb)
  from public, anon, authenticated;
grant execute on function public.execute_english_only_cleanup(jsonb)
  to service_role;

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
        when x.kind = 'own_draft' then exists(select 1 from agents_feed f where f.id::text = x.ref and f.project_id = p_project_id and f.workspace_id = p_workspace_id)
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

revoke all on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer)
  from public, anon, authenticated;
grant execute on function public.history_conversation_page(uuid, uuid, timestamptz, uuid, integer)
  to service_role;

revoke all on function private.composer_source_card_from_donor(text) from public, anon, authenticated;
revoke all on function private.composer_source_card_from_opportunity(text) from public, anon, authenticated;
revoke all on function private.expected_composer_source_snapshot(text, text) from public, anon, authenticated;
revoke all on function private.valid_composer_source_card(jsonb) from public, anon, authenticated;
revoke all on function private.valid_composer_reply_target(jsonb) from public, anon, authenticated;
revoke all on function private.valid_composer_source_snapshot(jsonb, text, text) from public, anon, authenticated;
revoke all on function private.populate_composer_source_snapshot() from public, anon, authenticated;
revoke all on function private.remove_donor_from_id_map(jsonb, text) from public, anon, authenticated;
revoke all on function private.delete_composer_source_guarded(text, text, uuid, uuid) from public, anon, authenticated;
