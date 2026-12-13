begin;

create table public.home_attempt_cards (
  scope_id uuid not null references public.home_scopes(id) on delete cascade,
  attempt_id uuid not null, card_id uuid not null, ordinal integer not null check(ordinal between 0 and 9),
  foreign key(attempt_id,scope_id) references public.home_attempts(id,scope_id) on delete cascade,
  foreign key(card_id,scope_id) references public.home_targets(id,scope_id) on delete cascade,
  primary key(attempt_id,card_id), unique(attempt_id,ordinal)
);
alter table public.home_attempt_cards owner to postgres;
alter table public.home_attempt_cards enable row level security;
revoke all on table public.home_attempt_cards from public,anon,authenticated,service_role;
grant select,insert on table public.home_attempt_cards to service_role;

create function private.home_participate(p_scope uuid,p_attempt uuid,p_card uuid) returns void
language plpgsql security definer set search_path='' as $$
declare ordinal integer;
begin
  if exists(select 1 from public.home_attempt_cards where attempt_id=p_attempt and card_id=p_card) then return; end if;
  select coalesce(max(c.ordinal)+1,0) into ordinal from public.home_attempt_cards c where c.attempt_id=p_attempt;
  if ordinal>=10 then raise exception 'home_capacity'; end if;
  insert into public.home_attempt_cards(scope_id,attempt_id,card_id,ordinal) values(p_scope,p_attempt,p_card,ordinal);
end $$;
create function private.home_participate_insert() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform private.home_participate(new.scope_id,new.attempt_id,new.id);
  return new;
end $$;
create trigger home_target_participation after insert on public.home_targets
for each row execute function private.home_participate_insert();

create function private.home_public_slots(p_scope uuid,p_card uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  with original as materialized (
    select v.*,t.kind,t.claim_id,t.preparation_operation_id,t.attempt_id,t.target_key,t.candidate,
      s.user_id,s.workspace_id,s.x_account_id,s.current_attempt_id,
      r as request,e.ref as evidence_ref,e.facts as result,
      (a.id is null or s.current_attempt_id is distinct from a.id or a.expires_at<=statement_timestamp()
        or a.invocation_state not in ('scheduled','running')
        or a.generation::text is distinct from v.original_inputs->'homeInvocation'->>'generation'
        or a.invocation_token::text is distinct from v.original_inputs->'homeInvocation'->>'invocationToken') as ended
    from public.home_preparation_slots v
    join public.home_targets t on t.id=v.card_id and t.scope_id=v.scope_id
    join public.home_scopes s on s.id=v.scope_id
    left join public.home_attempts a on a.id::text=v.original_inputs->'homeInvocation'->>'attemptId' and a.scope_id=s.id
    left join public.ai_credit_requests r on r.id=v.request_record_id and r.account_id=s.user_id and r.funding_kind='postmine_sponsored'
    left join public.ai_accounting_evidence e on e.ref=r.result_ref and e.account_id=s.user_id and e.kind='result'
    where v.scope_id=p_scope and v.card_id=p_card
  ), checked as materialized (
    select o.*,
      coalesce((o.request).id is not null
        and (o.request).request_id=o.request_id::text
        and (o.request).storage_fingerprint=o.payload_fingerprint
        and (o.request).model_fingerprint ~ '^[a-f0-9]{64}$'
        and (o.request).sponsor_binding->>'scopeId'=p_scope::text
        and (o.request).sponsor_binding->>'cardId'=p_card::text
        and (o.request).sponsor_binding->>'workspaceId'=o.workspace_id::text
        and (o.request).sponsor_binding->>'xAccountId'=o.x_account_id
        and (o.request).sponsor_binding->>'homeClaimId'=o.claim_id::text
        and (o.request).sponsor_binding->>'homeOperationId'=o.preparation_operation_id::text
        and (o.request).sponsor_binding->>'slotNumber'=o.slot::text
        and (o.request).sponsor_binding->>'slot'=case when o.kind='reply' then 'reply' else 'own_'||o.slot end
        and (o.request).sponsor_binding->'homeInvocation'=o.original_inputs->'homeInvocation'
        and (o.request).sponsor_binding->>'operationReceiptId'=o.operation_receipt_id
        and (o.request).sponsor_binding->>'admissionReceiptId'=o.admission_receipt_id
        and o.original_inputs->'model'->>'slot'=o.slot::text
        and o.dispatch->>'requestId'=o.request_id::text
        and o.dispatch->>'admissionReceiptId'=o.admission_receipt_id,false) as binding_valid
    from original o
  ), classified as (
    select c.*,
      coalesce(c.binding_valid and (c.request).status='finalized' and (c.request).router_start_id is not null
        and c.dispatch->>'state'='succeeded' and c.evidence_ref=(c.request).result_ref
        and c.result->>'requestRecordId'=(c.request).id::text
        and c.result->>'modelFingerprint'=(c.request).model_fingerprint
        and c.result->>'storageFingerprint'=c.payload_fingerprint
        and c.result->>'text'=c.text and btrim(c.text)<>''
        and (c.result->>'weightedLength')::integer>0
        and (c.result->>'weightedLength')::integer<=(c.result->>'allowedWeightedLength')::integer,false) as accepted,
      coalesce(c.binding_valid and (c.request).status='released' and (c.request).dispatch_closed
        and c.dispatch->>'state'='dispatched_failed'
        and c.dispatch->>'failureRetryEvidenceId'=(c.request).terminal_reason
        and exists(select 1 from public.ai_accounting_evidence f where f.account_id=c.user_id
          and f.ref=(c.request).terminal_reason and f.facts->>'requestRecordId'=(c.request).id::text),false) as failed
    from checked c
  )
  select coalesce(jsonb_agg(jsonb_build_object('slot',c.slot,'revision',c.revision,'requestId',c.request_id,
    'storageFingerprint',c.payload_fingerprint,'originalInputs',c.original_inputs,'dispatch',c.dispatch,'text',c.text,
    'requestRecordId',c.request_record_id,'operationReceiptId',c.operation_receipt_id,'admissionReceiptId',c.admission_receipt_id,
    'ended',c.ended,'bindingValid',c.binding_valid,'accepted',c.accepted,'failed',c.failed,
    'proof',case when c.binding_valid then
      private.billing_request_result(c.request,case when (c.request).status in ('reserved','unknown') then 'joined' else 'replay' end)
      ||(c.request).sponsor_binding||jsonb_build_object('requestRecordId',(c.request).id,
        'storageFingerprint',(c.request).storage_fingerprint,'modelFingerprint',(c.request).model_fingerprint,
        'payer','postmine','userDebit',0,'missionEligible',false,'requestStartId',(c.request).router_start_id,
        'dispatchClosed',(c.request).dispatch_closed,'failureRetryEvidenceId',case when c.failed then (c.request).terminal_reason end,
        'result',case when c.accepted then c.result||jsonb_build_object('resultRef',c.evidence_ref) end) end)
    order by c.slot),'[]'::jsonb) from classified c;
$$;

create function private.home_native_reply(p_scope uuid,p_card uuid,p_request uuid default null) returns jsonb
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
    and (target.post_id is null or account.id is not null)
  order by turn.created_at desc,turn.id limit 1;
$$;

create function public.home_read_public(p_user uuid,p_workspace uuid,p_x text) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('dbNow',statement_timestamp(),'scope',to_jsonb(s),'attempt',to_jsonb(a),
    'participation',coalesce((select jsonb_agg(to_jsonb(member) order by member.ordinal)
      from public.home_attempt_cards member where member.scope_id=s.id and member.attempt_id=a.id),'[]'::jsonb),
    'targets',coalesce((select jsonb_agg(to_jsonb(t)||jsonb_build_object(
      'slots',private.home_public_slots(s.id,t.id),
      'drafts',(select coalesce(jsonb_agg(to_jsonb(d) order by d.variant),'[]'::jsonb) from public.home_draft_refs d where d.scope_id=s.id and d.card_id=t.id),
      'native',private.home_native_reply(s.id,t.id),
      'answered',exists(select 1 from public.replies_response_evidence evidence where evidence.user_id=s.user_id
        and evidence.workspace_id=s.workspace_id and evidence.x_account_id=s.x_account_id
        and evidence.target_post_id=t.post_id and evidence.state='confirmed'),
      'sendReady',exists(select 1 from public.replies_inbox_items inbox join public.replies_posts post
        on post.workspace_id=inbox.workspace_id and post.user_id=inbox.user_id and post.x_account_id=inbox.x_account_id and post.x_post_id=inbox.x_post_id
        where inbox.user_id=s.user_id and inbox.workspace_id=s.workspace_id and inbox.x_account_id=s.x_account_id
          and inbox.x_post_id=t.post_id and inbox.eligibility='allowed' and post.availability='available'))
      order by t.position nulls last,t.target_key)
      from public.home_targets t where t.scope_id=s.id and (t.attempt_id=a.id
        or (t.position is not null and t.handled_at is null)
        or exists(select 1 from public.home_attempt_cards member where member.attempt_id=a.id and member.card_id=t.id))),'[]'::jsonb),
    'sources',coalesce((select jsonb_agg(to_jsonb(r) order by r.source,r.id) from public.home_source_steps r
      where r.scope_id=s.id and r.attempt_id=a.id),'[]'::jsonb))
  from public.home_scopes s left join public.home_attempts a on a.id=s.current_attempt_id and a.scope_id=s.id
  where s.user_id=p_user and s.workspace_id=p_workspace and s.x_account_id=p_x
    and exists(select 1 from public.workspaces w join public.workspace_members m on m.workspace_id=w.id
      where w.id=p_workspace and w.owner_id=p_user and m.user_id=p_user)
    and exists(select 1 from public.social_accounts account where account.workspace_id=p_workspace and account.platform='x'
      and account.disconnected_at is null and account.meta->>'xUserId'=p_x);
$$;

create function private.home_expose(s public.home_scopes,a public.home_attempts,p_prior boolean) returns void
language plpgsql security definer set search_path='' as $$
declare t public.home_targets; slots jsonb; n timestamptz:=clock_timestamp(); pos bigint:=s.next_position;
  total integer; own_total integer; eligible boolean;
begin
  perform 1 from public.home_attempts where scope_id=s.id order by id for update;
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  for t in select * from public.home_targets where scope_id=s.id
    and (attempt_id=a.id or (position is not null and handled_at is null)) order by position nulls last,reservation_ordinal,target_key loop
    if t.attempt_id=a.id or t.handled_at is null then perform private.home_participate(s.id,a.id,t.id); end if;
  end loop;
  for t in select * from public.home_targets where scope_id=s.id and handled_at is null and position is null
    and (p_prior or attempt_id=a.id) order by attempt_id,reservation_ordinal,target_key loop
    slots:=private.home_public_slots(s.id,t.id);
    if jsonb_array_length(slots)<>(case when t.kind='own' then 3 else 1 end)
      or (select count(*) from public.home_draft_refs where card_id=t.id and scope_id=s.id)<>(case when t.kind='own' then 3 else 1 end)
      or t.candidate->'scope'<>jsonb_build_object('userId',s.user_id,'workspaceId',s.workspace_id,'xAccountId',s.x_account_id)
      or t.candidate->>'targetKey' is distinct from t.target_key
      or t.candidate->>'source' is distinct from t.source or t.candidate->>'kind' is distinct from t.kind
      or exists(select 1 from jsonb_array_elements(slots) slot where slot->>'requestRecordId' is not null
        and not coalesce((slot->>'bindingValid')::boolean,false))
      or not exists(select 1 from public.home_source_steps source where source.scope_id=s.id
        and source.attempt_id=t.attempt_id and source.source=t.source
        and exists(select 1 from jsonb_array_elements(source.checkpoint->'candidates') candidate where candidate=t.candidate))
    then continue; end if;
    eligible:=exists(select 1 from jsonb_array_elements(slots) v where (v->>'accepted')::boolean
      or (t.kind='reply' and (v->>'bindingValid')::boolean and ((v->>'failed')::boolean or (v->>'ended')::boolean)));
    if not eligible then continue; end if;
    select count(*),count(*) filter(where card.kind='own') into total,own_total
      from public.home_targets card where card.scope_id=s.id and (
        (card.handled_at is null and (card.position is not null or (card.attempt_id=a.id and card.capacity_active)))
        or exists(select 1 from public.home_attempt_cards member where member.attempt_id=a.id and member.card_id=card.id));
    if not exists(select 1 from public.home_attempt_cards where attempt_id=a.id and card_id=t.id)
      and (total>=10 or (t.kind='own' and own_total>=2)) then continue; end if;
    perform private.home_participate(s.id,a.id,t.id);
    update public.home_targets set position=pos,first_shown_at=n,revision=revision+1 where id=t.id;
    pos:=pos+1;
  end loop;
  update public.home_scopes set next_position=pos where id=s.id;
end $$;

create or replace function public.home_admit_entry(p_user uuid,p_workspace uuid,p_x text,p_zone text,p_zone_source text,p_project uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; n timestamptz; d date;
begin
  s:=private.home_scope(p_user,p_workspace,p_x,true);
  if p_project is not null and not exists(select 1 from public.projects p join public.workspace_members m on m.workspace_id=p.workspace_id
    where p.id=p_project and p.workspace_id=p_workspace and m.user_id=p_user) then raise exception 'home_project_unavailable'; end if;
  if p_project is null and exists(select 1 from public.projects p join public.workspace_members m on m.workspace_id=p.workspace_id
    where p.workspace_id=p_workspace and m.user_id=p_user) then raise exception 'home_project_unavailable'; end if;
  if p_zone_source not in ('queue','browser_hint') or p_zone is null then raise exception 'home_invalid_zone'; end if;
  perform 1 from public.home_attempts where scope_id=s.id order by id for update;
  n:=clock_timestamp(); d:=(n at time zone p_zone)::date;
  select * into a from public.home_attempts where id=s.current_attempt_id and scope_id=s.id;
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  update public.home_targets set handled_at=n,handled_reason='expired',capacity_active=false,revision=revision+1
    where scope_id=s.id and handled_at is null and private.home_card_expired(first_shown_at,n);
  if a.id is not null and (n<a.ends_at or d<=s.greatest_local_day) then
    perform private.home_expose(s,a,true);
    return jsonb_build_object('disposition','joined','attemptId',a.id,'snapshot',public.home_read_public(p_user,p_workspace,p_x));
  end if;
  insert into public.home_attempts(scope_id,local_day,time_zone,zone_source,opened_at,ends_at,
    entry_scheduled_at,entry_expires_at,invocation_token,scheduled_at,expires_at,invocation_state,composer_project_id)
  values(s.id,d,p_zone,p_zone_source,n,private.home_day_end(n,p_zone),n,n+interval '330 seconds',gen_random_uuid(),n,n+interval '330 seconds','scheduled',p_project)
  returning * into a;
  update public.home_scopes set current_attempt_id=a.id,greatest_local_day=d where id=s.id;
  s.current_attempt_id:=a.id;
  perform private.home_expose(s,a,true);
  return jsonb_build_object('disposition','admitted','attemptId',a.id,'generation',a.generation,'invocationToken',a.invocation_token,
    'snapshot',public.home_read_public(p_user,p_workspace,p_x));
end $$;

create function public.home_expose_current(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  if s.current_attempt_id is distinct from p_attempt then raise exception 'home_not_found'; end if;
  select * into a from public.home_attempts where id=p_attempt and scope_id=s.id for update;
  if not found then raise exception 'home_not_found'; end if;
  perform private.home_expose(s,a,false);
  return public.home_read_public(p_user,p_workspace,p_x);
end $$;

create function public.home_reconcile_card(p_user uuid,p_workspace uuid,p_x text,p_card uuid,p_revision integer,p_kind text,p_receipt uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; t public.home_targets; native jsonb; ref public.home_draft_refs;
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into t from public.home_targets where id=p_card and scope_id=s.id;
  if not found then raise exception 'home_not_found'; end if;
  select * into a from public.home_attempts where id=t.attempt_id and scope_id=s.id for update;
  select * into t from public.home_targets where id=p_card and scope_id=s.id for update;
  if t.kind is distinct from p_kind or t.position is null then raise exception 'home_not_found'; end if;
  if t.revision is distinct from p_revision then raise exception 'home_stale_revision'; end if;
  if t.kind='reply' then
    native:=private.home_native_reply(s.id,t.id,p_receipt);
    if native is null then raise exception 'home_not_found'; end if;
    if native->>'status'<>'sent' then return false; end if;
  else
    select * into ref from public.home_draft_refs where card_id=t.id and scope_id=s.id and bound_post_id=p_receipt order by variant limit 1 for update;
    if not found or not exists(select 1 from public.posts post where post.id=p_receipt and post.author_id=p_user
      and post.workspace_id=p_workspace and post.project_id=ref.composer_project_id) then raise exception 'home_not_found'; end if;
  end if;
  if t.handled_at is not null then return false; end if;
  update public.home_targets set handled_at=clock_timestamp(),handled_reason=case when t.kind='reply' then 'replied' else 'draft_saved' end,
    capacity_active=false,revision=revision+1 where id=t.id;
  return true;
end $$;

create function public.home_select_free_own_posts(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_step uuid,p_revision integer,p_ranked text[])
returns text[] language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; a public.home_attempts; r public.home_source_steps; available integer; chosen text[];
begin
  s:=private.home_scope(p_user,p_workspace,p_x);
  select * into a from public.home_attempts where scope_id=s.id and id=p_attempt for update;
  if not found or s.current_attempt_id is distinct from a.id then raise exception 'home_not_found'; end if;
  select * into r from public.home_source_steps where scope_id=s.id and attempt_id=a.id and id=p_step and source='own' for update;
  if not found then raise exception 'home_not_found'; end if;
  if r.selection is not null then return r.selection; end if;
  if r.revision is distinct from p_revision or (a.invocation_state in ('scheduled','running') and a.expires_at>clock_timestamp())
    or not exists(select 1 from public.home_local_receipts receipt where receipt.scope_id=s.id
      and receipt.source_step_id=r.id and receipt.operation_id=r.operation_id and receipt.domain='source_read'
      and receipt.request_id::text=r.step->'dispatch'->>'requestId'
      and receipt.id::text=r.step->'dispatch'->>'admissionReceiptId') then return null; end if;
  if p_ranked is null or exists(select 1 from unnest(p_ranked) id where id is null or id !~ '^[1-9][0-9]*$')
    or cardinality(p_ranked)<>(select count(distinct id) from unnest(p_ranked) id) then raise exception 'home_invalid_selection'; end if;
  available:=least(2-(select count(*) from public.home_targets where scope_id=s.id and kind='own' and handled_at is null
    and (position is not null or (attempt_id=a.id and capacity_active))),
    10-(select count(*) from public.home_targets where scope_id=s.id and handled_at is null
    and (position is not null or (attempt_id=a.id and capacity_active))));
  select coalesce(array_agg(id order by ord),'{}') into chosen from (
    select rank.id,rank.ord from unnest(p_ranked) with ordinality rank(id,ord)
    where not exists(select 1 from public.home_targets t where t.scope_id=s.id and t.post_id=rank.id)
      and exists(select 1 from public.x_own_posts post where post.workspace_id=s.workspace_id and post.x_user_id=s.x_account_id
        and post.post_id=rank.id and post.kind in ('original','quote'))
    order by rank.ord limit greatest(0,available)
  ) eligible;
  update public.home_source_steps set selection=chosen,ranked_snapshot=p_ranked where id=r.id;
  return chosen;
end $$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where (n.nspname='private' and p.proname in ('home_participate','home_participate_insert','home_public_slots','home_native_reply','home_expose'))
      or (n.nspname='public' and p.proname in ('home_read_public','home_admit_entry','home_expose_current','home_reconcile_card','home_select_free_own_posts')) loop
    execute format('alter function %s owner to postgres',f.signature);
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f.signature);
    execute format('grant execute on function %s to service_role',f.signature);
  end loop;
end $$;
commit;
