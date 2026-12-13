alter table public.onboarding_signals
 add column profile_state text not null default 'pending' check (profile_state in ('pending','confirmed','skipped')),
 add column corpus jsonb not null default '{"status":"not_started","storedCount":0,"corpusVersion":null}',
 add column evidence_jobs jsonb not null default '{}',
 add column preliminary_stamp text,
 add column final_interests jsonb,
 add column final_corpus_version text,
 add column profile_draft jsonb not null default '{"text":"","status":"pending","code":null,"corpusVersion":null,"generatedAt":null}',
 add column candidates_status text not null default 'pending' check (candidates_status in ('pending','partial','ready','unavailable'));
update public.onboarding_signals set profile_state=case when profile_confirmed then 'confirmed' else 'pending' end,
 evidence=evidence-'profileDraft', evidence_checkpoint=evidence_checkpoint-'posts'-'nicheResult';
alter table public.onboarding_signals drop column profile_confirmed;
alter table public.onboarding_creator_candidates
 add column sources text[] not null default '{}',
 add column interaction_count integer not null default 0 check (interaction_count>=0),
 add column corpus_version text,
 add constraint onboarding_candidate_sources check (sources <@ array['liked','following','conversation','pool']::text[]);
update public.onboarding_signals s set selected_creators=coalesce((select jsonb_agg(c||jsonb_build_object('sources',coalesce((select to_jsonb(k.sources) from public.onboarding_creator_candidates k where k.workspace_id=s.workspace_id and k.x_user_id=s.x_user_id and k.creator_id=c->>'id'),'[]'::jsonb)))
 from jsonb_array_elements(s.selected_creators) c),'[]'::jsonb);
update public.onboarding_signals set evidence=jsonb_set(evidence,'{followings}',coalesce((select jsonb_agg(c||jsonb_build_object('sources',jsonb_build_array('following'))) from jsonb_array_elements(evidence->'followings') c),'[]'::jsonb))||jsonb_build_object('corpusVersion',null) where evidence is not null;

create or replace function public.onboarding_evidence_job(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype; b text:=coalesce(p_data->>'branch','dna'); j jsonb; ctx jsonb;
 v text; c jsonb; state text; deadline timestamptz;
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
  'preliminary',r.evidence,'preliminaryStamp',r.preliminary_stamp,'preliminaryStatus',r.evidence_status,'preliminaryCode',r.evidence_code,'final',r.final_interests,'profileState',r.profile_state);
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
   evidence_code=case when b='dna' then null else evidence_code end
   where workspace_id=p_workspace and x_user_id=p_x;
  return jsonb_build_object('claimed',true,'token',j->>'token','checkpoint',j->'checkpoint');
 end if;
 if j->>'status'<>'active' or j->>'token' is distinct from p_token::text or (j->>'deadlineAt')::timestamptz<=clock_timestamp() then return jsonb_build_object('live',false); end if;
 if b<>'dna' and p_data->>'corpusVersion' is not null and p_data->>'corpusVersion'<>v then
  j:=j||jsonb_build_object('status','pending','code','corpus_collecting');
  update public.onboarding_signals set evidence_jobs=jsonb_set(evidence_jobs,array[b],j),
   evidence_status=case when b='dna' then 'pending' else evidence_status end,
   evidence_code=case when b='dna' then 'corpus_collecting' else evidence_code end
   where workspace_id=p_workspace and x_user_id=p_x;
  return jsonb_build_object('live',false);
 end if;
 if p_action='live' then
  if b<>'dna' and j->'checkpoint'->>'corpusVersion' is not null and j->'checkpoint'->>'corpusVersion'<>v then return jsonb_build_object('live',false); end if;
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
  update public.onboarding_signals set final_interests=coalesce(final_interests,p_data->'niches'),final_corpus_version=coalesce(final_corpus_version,v)
   where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='draft_admit' and b='final' then
  if r.profile_state<>'pending' then return jsonb_build_object('live',true,'context',ctx); end if;
  if r.final_interests is null or r.profile_draft->>'status' in ('ready','empty') then return jsonb_build_object('live',false); end if;
  update public.onboarding_signals set profile_draft=jsonb_build_object('text','','status','active','code',null,'corpusVersion',v,'generatedAt',null)
   where workspace_id=p_workspace and x_user_id=p_x;
  return jsonb_build_object('live',true,'context',ctx);
 elsif p_action='draft_finish' and b='final' then
  if r.profile_state<>'pending' then return jsonb_build_object('live',false); end if;
  if r.profile_draft->>'status'<>'active' or r.profile_draft->>'corpusVersion'<>v or p_data->>'status' not in ('ready','empty')
   or length(p_data->>'text')>500 then return jsonb_build_object('live',false); end if;
  update public.onboarding_signals set profile_draft=jsonb_build_object('text',p_data->>'text','status',p_data->>'status','code',p_data->>'code','corpusVersion',v,'generatedAt',clock_timestamp())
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
   update public.onboarding_creator_candidates set corpus_version=v where workspace_id=p_workspace and x_user_id=p_x;
  end if;
 else raise exception 'onboarding_invalid_action'; end if;
 return jsonb_build_object('live',true);
end $$;

create or replace function public.onboarding_mutate(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype; cards jsonb; c jsonb; ids text[]; fact_result jsonb; view jsonb; niche text;
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 if p_action='init' then
  insert into public.onboarding_signals(workspace_id,x_user_id,project_id) values(p_workspace,p_x,p_project) on conflict do nothing;
 end if;
 select * into r from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x for update;
 if not found then raise exception 'onboarding_not_started'; end if;
 if r.project_id<>p_project then raise exception 'onboarding_project_changed'; end if;
 if p_action in ('init','deal') and jsonb_array_length(r.deck)=0 and r.completed_at is null then
  if r.evidence_status='ready' and jsonb_typeof(r.evidence->'niches')='array' then
   niche:=r.evidence->'niches'->>0;
   view:=private.onboarding_pool_view(niche);
   if jsonb_array_length(view->'deck')=6 then
    update public.onboarding_signals set deck=view->'deck',deck_niche=niche,deck_status='ready',deck_code=null where workspace_id=p_workspace and x_user_id=p_x;
    for c in select value->'author' from jsonb_array_elements(view->'cards') loop
     if c->>'id'=p_x then continue; end if;
     insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile,sources)
      values(p_workspace,p_x,c->>'id',c,array['pool']) on conflict(workspace_id,x_user_id,creator_id) do update
      set sources=array(select distinct s from unnest(onboarding_creator_candidates.sources||array['pool']) s order by s);
    end loop;
   elsif p_action='deal' then
    update public.onboarding_signals set deck_niche=niche,deck_status=coalesce(p_data->>'status',view->>'status'),deck_code=case when p_data ? 'status' then p_data->>'code' else view->>'code' end where workspace_id=p_workspace and x_user_id=p_x;
   end if;
  elsif p_action='deal' then
   update public.onboarding_signals set deck_niche=null,deck_status=coalesce(p_data->>'status','active'),deck_code=p_data->>'code' where workspace_id=p_workspace and x_user_id=p_x;
  end if;
 elsif p_action='swipe' then
  select value into c from jsonb_array_elements(r.deck) where value->>'postId'=p_data->>'postId';
  if c is null then raise exception 'onboarding_card_not_in_deck'; end if;
  if r.completed_at is not null and (r.votes->(c->>'postId')->>'liked')::boolean is distinct from (p_data->>'liked')::boolean then raise exception 'onboarding_completed'; end if;
  update public.onboarding_signals set votes=jsonb_set(votes,array[c->>'postId'],jsonb_build_object('postId',c->>'postId','liked',(p_data->>'liked')::boolean,'format',c->>'format','niche',c->>'niche')) where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='profile' then
  if jsonb_typeof(p_data)<>'object' or (select count(*) from jsonb_object_keys(p_data))<>1 then raise exception 'onboarding_invalid_profile'; end if;
  if p_data='{"skip":true}'::jsonb then
   update public.onboarding_signals set profile_state='skipped' where workspace_id=p_workspace and x_user_id=p_x;
  elsif jsonb_typeof(p_data->'aboutMe')='string' and length(btrim(p_data->>'aboutMe')) between 1 and 500 then
   select public.patch_project_profile_with_markers(p_project,p_workspace,'{}'::jsonb,array['about_me'],false,btrim(p_data->>'aboutMe'),p_user,'profile_edit') into fact_result;
   update public.onboarding_signals set profile_state='confirmed' where workspace_id=p_workspace and x_user_id=p_x;
  else raise exception 'onboarding_invalid_profile'; end if;
  if r.profile_draft->>'status'='active' then
   update public.onboarding_signals set profile_draft=profile_draft||jsonb_build_object('status','unavailable','code',null),
    evidence_jobs=jsonb_set(evidence_jobs,'{final}',coalesce(evidence_jobs->'final','{}')||jsonb_build_object('status','ready'))
    where workspace_id=p_workspace and x_user_id=p_x;
  end if;
 elsif p_action='selection' then
  if r.completed_at is not null then raise exception 'onboarding_completed'; end if;
  select array_agg(value) into ids from jsonb_array_elements_text(p_data->'creatorIds');
  if coalesce(cardinality(ids),0)>3 or coalesce(cardinality(ids),0)<>(select count(distinct value) from unnest(ids) value) then raise exception 'onboarding_invalid_creators'; end if;
  select coalesce(jsonb_agg(profile||jsonb_build_object('sources',sources) order by array_position(ids,creator_id)),'[]'::jsonb) into cards from public.onboarding_creator_candidates where workspace_id=p_workspace and x_user_id=p_x and creator_id=any(ids);
  if jsonb_array_length(cards)<>coalesce(cardinality(ids),0) then raise exception 'onboarding_unknown_creator'; end if;
  if cards is distinct from r.selected_creators then
   update public.onboarding_signals set selected_creators=cards,selection_version=gen_random_uuid() where workspace_id=p_workspace and x_user_id=p_x;
  end if;
 elsif p_action='search_results' then
  for c in select value from jsonb_array_elements(p_data->'candidates') loop
   if c->>'id'=p_x then continue; end if;
   insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile) values(p_workspace,p_x,c->>'id',c)
    on conflict(workspace_id,x_user_id,creator_id) do update set profile=excluded.profile;
  end loop;
  update public.onboarding_signals set creator_search_usage=creator_search_usage||coalesce(p_data->'usage','[]'::jsonb) where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='complete' then
  if (select count(*) from jsonb_object_keys(r.votes))<>6 or r.profile_state='pending' then raise exception 'onboarding_incomplete'; end if;
  update public.onboarding_signals set completed_at=coalesce(completed_at,clock_timestamp()) where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action not in ('init','deal') then raise exception 'onboarding_invalid_action'; end if;
 return coalesce(fact_result,jsonb_build_object('ok',true));
end $$;

create or replace function public.onboarding_pool_job(p_niche text,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_pool_claims%rowtype; c jsonb; waiting jsonb := '[]'; w record;
 known_view jsonb; general_view jsonb; view jsonb; item jsonb;
begin
 if p_action='view' then return private.onboarding_pool_view(p_niche); end if;
 if p_niche is null or p_niche not in ('artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes')
 then raise exception 'onboarding_invalid_niche'; end if;
 insert into public.onboarding_pool_claims(niche) values(p_niche) on conflict do nothing;
 select * into r from public.onboarding_pool_claims where niche=p_niche for update;
 if p_action='claim' then
  if r.status='active' and r.deadline_at>clock_timestamp() then return jsonb_build_object('claimed',false); end if;
  if p_data->>'mode'='demand' and (select count(*) from public.onboarding_seed_posts where niche=p_niche)>=6 then
   return jsonb_build_object('claimed',false,'status','ready');
  end if;
  update public.onboarding_pool_claims set status='active',token=gen_random_uuid(),deadline_at=clock_timestamp()+least(300000,greatest(1,coalesce((p_data->>'budgetMs')::integer,300000)))*interval '1 millisecond',code=null,
   checkpoint=case when r.status in ('unavailable','active') then r.checkpoint else '{}'::jsonb end where niche=p_niche returning * into r;
  return jsonb_build_object('claimed',true,'token',r.token,'checkpoint',r.checkpoint);
 end if;
 if r.status<>'active' or r.token is distinct from p_token or r.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
 if p_action='live' then return jsonb_build_object('live',true,'remainingMs',floor(extract(epoch from (r.deadline_at-clock_timestamp()))*1000)); end if;
 if p_action='checkpoint' then update public.onboarding_pool_claims set checkpoint=p_data,updated_at=clock_timestamp() where niche=p_niche;
 elsif p_action='finish' then
  perform 1 from public.onboarding_seed_posts where niche=p_niche order by post_id for update;
  for w in select workspace_id,x_user_id,evidence->'niches'->>0 as niche from public.onboarding_signals
   where evidence_status='ready' and (evidence->'niches'->>0=p_niche or evidence->'niches'='[]'::jsonb)
    and jsonb_array_length(deck)=0 and completed_at is null order by workspace_id,x_user_id for update loop
   waiting:=waiting||jsonb_build_array(jsonb_build_object('workspace',w.workspace_id,'x',w.x_user_id,'niche',w.niche));
  end loop;
  if r.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
  if p_data->>'status' in ('ready','empty') then
   for c in select value from jsonb_array_elements(p_data->'cards') loop
    insert into public.onboarding_seed_posts(niche,post_id,card) values(p_niche,c->>'postId',c) on conflict(niche,post_id) do update set card=excluded.card;
   end loop;
  end if;
  update public.onboarding_pool_claims set status=p_data->>'status',code=p_data->>'code',updated_at=clock_timestamp() where niche=p_niche;
  if jsonb_array_length(waiting)>0 then
   known_view:=private.onboarding_pool_view(p_niche);
   if exists(select 1 from jsonb_array_elements(waiting) where value->>'niche' is null) then general_view:=private.onboarding_pool_view(null); end if;
   for item in select value from jsonb_array_elements(waiting) loop
    view:=case when item->>'niche' is null then general_view else known_view end;
    update public.onboarding_signals set deck=case when jsonb_array_length(view->'deck')=6 then view->'deck' else deck end,
     deck_niche=item->>'niche',deck_status=view->>'status',deck_code=view->>'code'
     where workspace_id=(item->>'workspace')::uuid and x_user_id=item->>'x' and jsonb_array_length(deck)=0 and completed_at is null;
    for c in select value->'author' from jsonb_array_elements(view->'cards') loop
     if c->>'id'=item->>'x' then continue; end if;
     insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile,sources)
      values((item->>'workspace')::uuid,item->>'x',c->>'id',c,array['pool']) on conflict(workspace_id,x_user_id,creator_id) do update
      set sources=array(select distinct s from unnest(onboarding_creator_candidates.sources||array['pool']) s order by s);
    end loop;
   end loop;
  end if;
 else raise exception 'onboarding_invalid_action'; end if;
 return jsonb_build_object('live',true);
end $$;
