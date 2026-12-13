
create or replace function public.onboarding_evidence_job(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype; b text:=coalesce(p_data->>'branch','dna'); j jsonb; ctx jsonb;
 v text; c jsonb; state text; deadline timestamptz; view jsonb; issue_logs jsonb:='[]'; issue_started timestamptz:=clock_timestamp();
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 select corpus_version::text into v from public.x_own_post_corpus where workspace_id=p_workspace and x_user_id=p_x for share;
 v:=coalesce(v,'0');
 select * into r from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x and project_id=p_project for update;
 if not found then raise exception 'onboarding_not_started'; end if;
 if b not in ('dna','final','candidates') then raise exception 'onboarding_invalid_action'; end if;
 j:=coalesce(r.evidence_jobs->b,'{}');
 if b='dna' then
  j:=jsonb_build_object('status',r.evidence_status,'token',r.evidence_token,'deadlineAt',r.evidence_deadline_at,'checkpoint',r.evidence_checkpoint,'code',r.evidence_code);
 end if;
 ctx:=jsonb_build_object('profile',r.evidence_checkpoint->'profile','followings',coalesce(r.evidence_jobs->'candidates'->'checkpoint'->'followings','[]'),
  'followingStatus',case when r.evidence_jobs->'candidates'->'checkpoint'->>'followingStatus' in ('ready','unavailable') then r.evidence_jobs->'candidates'->'checkpoint'->>'followingStatus'
   when r.evidence_jobs->'candidates'->>'status'='active' and (r.evidence_jobs->'candidates'->>'deadlineAt')::timestamptz<=clock_timestamp() then 'unavailable' else 'pending' end,
  'preliminary',r.evidence,'preliminaryStamp',r.preliminary_stamp,'preliminaryStatus',r.evidence_status,'preliminaryCode',r.evidence_code,'final',r.final_interests,
  'profileState',r.profile_state,'draftStatus',r.profile_draft->>'status');
 if p_action='claim' then
  if (r.completed_at is not null and b='dna') or j->>'status'='ready' or (b='dna' and r.evidence_status='ready')
   then return jsonb_build_object('claimed',false,'status','ready'); end if;
  if j->>'status'='active' and (j->>'deadlineAt')::timestamptz>clock_timestamp()
   then return jsonb_build_object('claimed',false,'status','active'); end if;
  if j->>'status' in ('unavailable','partial') and coalesce((p_data->>'retry')::boolean,false)=false
   then return jsonb_build_object('claimed',false,'status',j->>'status'); end if;
  if b='final' and r.final_interests is not null and (r.profile_state<>'pending' or r.profile_draft->>'status' in ('ready','empty')) then
   update public.onboarding_signals set evidence_jobs=jsonb_set(evidence_jobs,array[b],j||jsonb_build_object('status','ready')) where workspace_id=p_workspace and x_user_id=p_x;
   return jsonb_build_object('claimed',false,'status','ready');
  end if;
  deadline:=clock_timestamp()+least(300000,greatest(1,coalesce((p_data->>'budgetMs')::integer,300000)))*interval '1 millisecond';
  j:=j||jsonb_build_object('status','active','code',null,'token',gen_random_uuid(),'deadlineAt',deadline,'checkpoint',coalesce(j->'checkpoint','{}'));
  if b<>'dna' and j->'checkpoint'->>'corpusVersion' is not null and j->'checkpoint'->>'corpusVersion'<>v then
   j:=jsonb_set(j,'{checkpoint}',(j->'checkpoint')-'corpusVersion'-'nicheResult'-'draft'-'stamp');
  end if;
  update public.onboarding_signals set evidence_jobs=jsonb_set(evidence_jobs,array[b],j),
   evidence_status=case when b='dna' then 'active' else evidence_status end,
   evidence_token=case when b='dna' then (j->>'token')::uuid else evidence_token end,
   evidence_deadline_at=case when b='dna' then deadline else evidence_deadline_at end,
   evidence_code=case when b='dna' then null else evidence_code end,
   deck_status=case when b='dna' and jsonb_array_length(deck)<6 and completed_at is null
    and not (deck_status='unavailable' and deck_code='storage_unavailable') then 'active' else deck_status end
   where workspace_id=p_workspace and x_user_id=p_x;
  return jsonb_build_object('claimed',true,'token',j->>'token','checkpoint',j->'checkpoint');
 end if;
if p_action='draft_early' and b='dna' then
 if r.evidence_token is distinct from p_token or r.evidence_status not in ('active','ready') or r.profile_state<>'pending'
  or coalesce(r.profile_draft->>'status','pending') in ('active','ready','empty')
  or not coalesce(case when p_data->>'corpusVersion' ~ '^[0-9]+$' then (p_data->>'corpusVersion')::bigint<=v::bigint end,false)
  or jsonb_typeof(p_data->'text') is distinct from 'string' or length(p_data->>'text') not between 1 and 500 then
  return jsonb_build_object('live',false);
 end if;
 update public.onboarding_signals set profile_draft=jsonb_build_object('text',p_data->>'text','status','ready','code',null,'corpusVersion',p_data->>'corpusVersion','generatedAt',clock_timestamp())
  where workspace_id=p_workspace and x_user_id=p_x;
 return jsonb_build_object('live',true);
end if;
 if j->>'status'<>'active' or j->>'token' is distinct from p_token::text or (j->>'deadlineAt')::timestamptz<=clock_timestamp() then return jsonb_build_object('live',false); end if;
 if b<>'dna' and p_data->>'corpusVersion' is not null
  and (case when p_data->>'corpusVersion' ~ '^[0-9]+$' then (p_data->>'corpusVersion')::bigint>v::bigint else true end) then
  j:=j||jsonb_build_object('status','pending','code','corpus_collecting');
  update public.onboarding_signals set evidence_jobs=jsonb_set(evidence_jobs,array[b],j),
   evidence_status=case when b='dna' then 'pending' else evidence_status end,
   evidence_code=case when b='dna' then 'corpus_collecting' else evidence_code end
   where workspace_id=p_workspace and x_user_id=p_x;
  return jsonb_build_object('live',false);
 end if;
 if p_action='live' then
  if b<>'dna' and j->'checkpoint'->>'corpusVersion' is not null
   and (case when j->'checkpoint'->>'corpusVersion' ~ '^[0-9]+$' then (j->'checkpoint'->>'corpusVersion')::bigint>v::bigint else true end) then return jsonb_build_object('live',false); end if;
  if b='final' and r.profile_draft->>'status'='active' and r.profile_state<>'pending' then return jsonb_build_object('live',false); end if;
  return jsonb_build_object('live',true,'remainingMs',floor(extract(epoch from ((j->>'deadlineAt')::timestamptz-clock_timestamp()))*1000));
 elsif p_action='context' then return jsonb_build_object('live',true,'context',ctx);
 elsif p_action='coverage' then
  update public.onboarding_signals set corpus=jsonb_build_object('status',p_data->'coverage'->>'status','storedCount',(p_data->'coverage'->>'storedCount')::integer,'corpusVersion',v)
   where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='checkpoint' then
  if b='final' and p_data ? 'draft' and r.profile_state<>'pending' then return jsonb_build_object('live',false); end if;
  j:=jsonb_set(j,'{checkpoint}',p_data-'branch'-'posts');
  update public.onboarding_signals set evidence_jobs=jsonb_set(evidence_jobs,array[b],j),
   evidence_checkpoint=case when b='dna' then p_data-'branch'-'posts' else evidence_checkpoint end where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='interests' and b='final' then
  update public.onboarding_signals set final_interests=coalesce(final_interests,p_data->'niches'),final_corpus_version=coalesce(final_corpus_version,p_data->>'corpusVersion')
   where workspace_id=p_workspace and x_user_id=p_x returning * into r;
  if jsonb_array_length(r.deck)<6 and r.completed_at is null then
   issue_logs:=issue_logs||private.onboarding_deck_persist(p_workspace,p_x,private.onboarding_deck_view(r,false),issue_started);
  end if;
 elsif p_action='draft_admit' and b='final' then
  if r.profile_state<>'pending' then return jsonb_build_object('live',true,'context',ctx); end if;
  if r.final_interests is null then return jsonb_build_object('live',false); end if;
  if r.profile_draft->>'status' in ('ready','empty') then return jsonb_build_object('live',true,'context',ctx); end if;
  update public.onboarding_signals set profile_draft=jsonb_build_object('text','','status','active','code',null,'corpusVersion',p_data->>'corpusVersion','generatedAt',null)
   where workspace_id=p_workspace and x_user_id=p_x;
  return jsonb_build_object('live',true,'context',ctx);
 elsif p_action='draft_finish' and b='final' then
  if r.profile_state<>'pending' then return jsonb_build_object('live',false); end if;
  if r.profile_draft->>'status'<>'active' or p_data->>'status' not in ('ready','empty')
   or length(p_data->>'text')>500 then return jsonb_build_object('live',false); end if;
  update public.onboarding_signals set profile_draft=jsonb_build_object('text',p_data->>'text','status',p_data->>'status','code',p_data->>'code','corpusVersion',p_data->>'corpusVersion','generatedAt',clock_timestamp())
   where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='draft_fail' and b='final' then
  if r.profile_state='pending' and r.final_interests is not null and r.profile_draft->>'status' not in ('ready','empty') then
   update public.onboarding_signals set profile_draft=profile_draft||jsonb_build_object('status','unavailable','code',p_data->>'code') where workspace_id=p_workspace and x_user_id=p_x;
  end if;
 elsif p_action='candidates' and b='candidates' then
  for c in select value from jsonb_array_elements(p_data->'candidates') loop
   if c->>'id'=p_x then continue; end if;
   insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile,sources,interaction_count,corpus_version)
    values(p_workspace,p_x,c->>'id',c-'interactionCount'-'corpusVersion',array(select jsonb_array_elements_text(c->'sources')),coalesce((c->>'interactionCount')::integer,0),c->>'corpusVersion')
    on conflict(workspace_id,x_user_id,creator_id) do update set profile=excluded.profile,
     sources=array(select distinct s from unnest(onboarding_creator_candidates.sources||excluded.sources) s order by s),
     interaction_count=greatest(onboarding_creator_candidates.interaction_count,excluded.interaction_count),
     corpus_version=coalesce(excluded.corpus_version,onboarding_creator_candidates.corpus_version);
  end loop;
  update public.onboarding_signals set candidates_status=p_data->>'status' where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='finish' then
  state:=p_data->>'status';
  if b='final' and r.profile_state<>'pending' and r.final_interests is not null then state:='ready'; end if;
  if state not in ('pending','ready','partial','unavailable') then raise exception 'onboarding_invalid_action'; end if;
  j:=j||jsonb_build_object('status',state,'code',p_data->>'code','corpusVersion',p_data->>'corpusVersion');
  update public.onboarding_signals set evidence_jobs=jsonb_set(evidence_jobs,array[b],j),
   evidence_status=case when b='dna' then state else evidence_status end,
   evidence_code=case when b='dna' then p_data->>'code' else evidence_code end,
   evidence=case when b='dna' then coalesce(p_data->'result',evidence) else evidence end,
   preliminary_stamp=case when b='dna' then coalesce(p_data->>'stamp',preliminary_stamp) else preliminary_stamp end,
   candidates_status=case when b='candidates' and state in ('ready','partial','unavailable') then state else candidates_status end
   where workspace_id=p_workspace and x_user_id=p_x;
  if b='candidates' and p_data->>'corpusVersion' is not null then
   update public.onboarding_creator_candidates set corpus_version=p_data->>'corpusVersion' where workspace_id=p_workspace and x_user_id=p_x and corpus_version is null;
  end if;
 else raise exception 'onboarding_invalid_action'; end if;
 return jsonb_build_object('live',true,'deckIssues',issue_logs);
end $$;
