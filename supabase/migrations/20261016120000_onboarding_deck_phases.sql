
drop function private.onboarding_deck_view(public.onboarding_signals);
drop function private.onboarding_pool_view(text[],boolean);

do $$
declare con record;
begin
 for con in select conname from pg_constraint where conrelid='public.onboarding_signals'::regclass and contype='c'
   and pg_get_constraintdef(oid) like '%jsonb_array_length(deck)%' loop
  execute format('alter table public.onboarding_signals drop constraint %I', con.conname);
 end loop;
end $$;
alter table public.onboarding_signals add constraint onboarding_signals_deck_phase_check check (jsonb_array_length(deck) in (0,2,6));

create function private.onboarding_pool_view(p_niches text[],p_scoped boolean,p_issued jsonb,p_slots integer)
returns jsonb language plpgsql set search_path='' as $$
declare
 topics text[] := array['artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes'];
 formats text[] := array['curated_resource_list','before_after','numbered_list','question_hook','motivational_imperative','framework','contrarian_take','quote_attribution','story_arc','observation'];
 candidates jsonb; cards jsonb; eligible jsonb; deck jsonb := '[]'; c jsonb;
 ex_ids text[] := '{}'; ex_authors text[] := '{}';
 used_ids text[] := '{}'; used_topics text[] := '{}'; used_formats text[] := '{}'; used_authors text[] := '{}';
 target text; claim public.onboarding_pool_claims%rowtype; state text; code text;
begin
 if not coalesce(p_niches <@ topics,false) then raise exception 'onboarding_invalid_niche'; end if;
 if p_slots is null or p_slots<1 or jsonb_typeof(p_issued) is distinct from 'array' or jsonb_array_length(p_issued)+p_slots>6 then raise exception 'onboarding_invalid_action'; end if;
 select coalesce(array_agg(value->>'postId'),'{}'::text[]),coalesce(array_agg(value->'author'->>'id'),'{}'::text[]),
  coalesce(array_agg(value->>'niche'),'{}'::text[]),coalesce(array_agg(value->>'format'),'{}'::text[])
  into ex_ids,ex_authors,used_topics,used_formats from jsonb_array_elements(p_issued);
 used_ids:=ex_ids; used_authors:=ex_authors;
 select coalesce(jsonb_agg(s.card order by t.ord,f.ord,s.post_id),'[]'::jsonb) into candidates
 from unnest(topics) with ordinality t(niche,ord)
 cross join unnest(formats) with ordinality f(format,ord)
 cross join lateral (
  select distinct on (card->'author'->>'id') post_id,card from public.onboarding_seed_posts
  where niche=t.niche and card->>'format'=f.format
   and private.onboarding_pool_admitted(card)
   and card->>'postId'=post_id and length(post_id)>0 and card->>'niche'=t.niche
   and jsonb_typeof(card->'text')='string' and length(card->>'text') between 60 and 450
   and length(card->'author'->>'id')>0 and length(card->'author'->>'name')>0
   and length(card->'author'->>'handle')>0 and length(card->>'permalink')>0
   and not (card->>'postId'=any(ex_ids)) and not (card->'author'->>'id'=any(ex_authors))
  order by card->'author'->>'id',post_id limit 6
 ) s where cardinality(p_niches)=0 or t.niche=any(p_niches);
 select coalesce(jsonb_agg(card order by array_position(topics,card->>'niche'),array_position(formats,card->>'format'),card->>'postId'),'[]'::jsonb) into cards
 from (
  select distinct on (value->>'postId') value as card from jsonb_array_elements(candidates)
  order by value->>'postId',array_position(topics,value->>'niche'),array_position(formats,value->>'format')
 ) unique_cards;
 select coalesce(jsonb_agg(value order by ord),'[]'::jsonb) into eligible
 from jsonb_array_elements(cards) with ordinality e(value,ord)
 where not (value->>'postId'=any(ex_ids)) and not (value->'author'->>'id'=any(ex_authors));
 for i in 1..p_slots loop
  select value into c from jsonb_array_elements(eligible)
  where not (value->>'postId'=any(used_ids)) and not (value->'author'->>'id'=any(used_authors))
  order by (value->>'niche'=any(used_topics)),(value->>'format'=any(used_formats)),
   array_position(topics,value->>'niche'),array_position(formats,value->>'format'),value->>'postId' limit 1;
  exit when not found;
  deck:=deck||jsonb_build_array(c);
  used_ids:=array_append(used_ids,c->>'postId');
  used_topics:=array_append(used_topics,c->>'niche');
  used_formats:=array_append(used_formats,c->>'format');
  used_authors:=array_append(used_authors,c->'author'->>'id');
 end loop;
 if jsonb_array_length(deck)=p_slots then
  return jsonb_build_object('cards',cards,'deck',deck,'target',null,'status','ready','code',null);
 end if;
 if p_scoped and cardinality(p_niches)>0 then
  select t.niche into target from unnest(topics) with ordinality t(niche,ord)
  left join public.onboarding_pool_claims j on j.niche=t.niche
  cross join lateral (
   select count(distinct value->'author'->>'id') as authors from jsonb_array_elements(candidates)
   where value->>'niche'=t.niche and not (value->>'postId'=any(ex_ids)) and not (value->'author'->>'id'=any(ex_authors))
  ) stock where t.niche=any(p_niches)
  order by case when j.status='active' and j.deadline_at>clock_timestamp() then 0
   when j.status is null or j.status in ('pending','ready') then 1 else 2 end,stock.authors,t.ord limit 1;
  select * into claim from public.onboarding_pool_claims where niche=target;
 else
  select t.niche into target from unnest(topics) with ordinality t(niche,ord)
  cross join lateral (
   select count(distinct value->>'postId') as posts,count(distinct value->>'format') as styles,
    count(distinct value->'author'->>'id') as authors
   from jsonb_array_elements(candidates) where value->>'niche'=t.niche
    and not (value->>'postId'=any(ex_ids)) and not (value->'author'->>'id'=any(ex_authors))
  ) stock where cardinality(p_niches)=0 or t.niche=any(p_niches)
  order by stock.posts,stock.styles,stock.authors,t.ord limit 1;
  select * into claim from public.onboarding_pool_claims
  where cardinality(p_niches)=0 or niche=any(p_niches)
  order by (status='active' and deadline_at>clock_timestamp()) desc,updated_at desc,array_position(topics,niche) limit 1;
 end if;
 if claim.status='active' then
  state:=case when claim.deadline_at>clock_timestamp() then 'active' else 'unavailable' end;
  code:=case when state='active' then null else 'deadline_exceeded' end;
 elsif claim.status='unavailable' then state:='unavailable'; code:=claim.code;
 elsif claim.status is null or claim.status='pending' then state:='pending'; code:=null;
 else state:='empty'; code:='insufficient_pool'; end if;
 return jsonb_build_object('cards',cards,'deck','[]'::jsonb,'target',target,'status',state,'code',code);
end $$;
revoke all on function private.onboarding_pool_view(text[],boolean,jsonb,integer) from public,anon,authenticated,service_role;

create function private.onboarding_deck_view(p_run public.onboarding_signals,p_fallback boolean)
returns jsonb language plpgsql set search_path='' as $$
declare
 topics text[] := array['artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes'];
 issued jsonb := coalesce(p_run.deck,'[]'::jsonb);
 issued_len integer := jsonb_array_length(coalesce(p_run.deck,'[]'::jsonb));
 base jsonb; full_deck jsonb; selected jsonb; niches text[] := '{}'; pool jsonb; cards jsonb := '[]'; target text;
 state text; code text; ready boolean := false;
begin
 if issued_len>=6 or p_run.completed_at is not null then
  return jsonb_build_object('cards','[]'::jsonb,'deck',issued,'append',false,'target',null,'niches','[]'::jsonb,'niche',null,
   'selectionReady',false,'status',case when issued_len=6 then 'ready' else 'unavailable' end,
   'code',case when issued_len=6 then null else 'storage_unavailable' end,'preservePreparation',false);
 end if;
 base:=issued;
 if issued_len=0 then
  pool:=private.onboarding_pool_view('{}'::text[],false,'[]'::jsonb,2);
  if jsonb_array_length(pool->'deck')=2 then base:=pool->'deck'; cards:=pool->'cards'; end if;
 end if;
 full_deck:=base;
 if p_run.final_interests is not null then selected:=p_run.final_interests;
 elsif p_run.evidence_status='ready' then selected:=p_run.evidence->'niches';
 else
  state:=case when p_run.evidence_status='unavailable' then 'unavailable'
   when p_run.evidence_status='active' and (p_run.evidence_deadline_at is null or p_run.evidence_deadline_at<=clock_timestamp()) then 'unavailable' else 'active' end;
  code:=case when p_run.evidence_status='unavailable' or p_run.evidence_status='partial' then p_run.evidence_code
   when state='unavailable' then 'deadline_exceeded' else null end;
 end if;
 if selected is not null or p_run.final_interests is not null or p_run.evidence_status='ready' then
  if jsonb_typeof(selected) is distinct from 'array' then state:='unavailable'; code:='storage_unavailable';
  elsif exists(select 1 from jsonb_array_elements(selected) e where jsonb_typeof(e) is distinct from 'string' or not (e#>>'{}'=any(topics))) then
   state:='unavailable'; code:='storage_unavailable';
  else
   select coalesce(array_agg(t.niche order by t.ord),'{}'::text[]) into niches
   from unnest(topics) with ordinality t(niche,ord) where selected ? t.niche;
   ready:=true;
   pool:=private.onboarding_pool_view(niches,true,base,6-jsonb_array_length(base));
   cards:=pool->'cards'; target:=pool->>'target';
   if pool->>'status'='ready' then full_deck:=base||(pool->'deck'); state:='ready'; code:=null;
   else state:=pool->>'status'; code:=pool->>'code'; end if;
  end if;
 end if;
 if not ready and p_fallback and p_run.evidence_status='unavailable' then
  pool:=private.onboarding_pool_view('{}'::text[],false,base,6-jsonb_array_length(base));
  if pool->>'status'='ready' then full_deck:=base||(pool->'deck'); state:='ready'; code:=null; cards:=pool->'cards'; end if;
 end if;
 if state<>'ready' then
  if p_run.deck_status='unavailable' and p_run.deck_code='storage_unavailable' then state:='unavailable'; code:='storage_unavailable';
  elsif ready and state='active' then null; -- Selected live lease is read projection only.
  elsif ready and issued_len<6 and p_run.deck_status='active' and (p_run.evidence_deadline_at is null or p_run.evidence_deadline_at<=clock_timestamp()) then
   state:='unavailable'; code:='deadline_exceeded';
  elsif ready and issued_len<6 and state='pending' then
   state:=case when p_run.deck_status='active' and p_run.evidence_deadline_at>clock_timestamp() then 'active' else 'empty' end;
   code:=case when state='active' then null else 'insufficient_pool' end;
  end if;
 end if;
 return jsonb_build_object('cards',coalesce(cards,'[]'::jsonb),'deck',full_deck,'append',jsonb_array_length(full_deck)>issued_len,
  'target',target,'selectionReady',ready,'niches',coalesce(to_jsonb(niches),'[]'::jsonb),
  'niche',case when cardinality(niches)=1 then niches[1] else null end,'status',state,'code',code,
  'preservePreparation',state='active' or (p_run.deck_status='active' and state<>'ready' and code is distinct from 'storage_unavailable'));
end $$;
revoke all on function private.onboarding_deck_view(public.onboarding_signals,boolean) from public,anon,authenticated,service_role;

create function private.onboarding_deck_persist(p_workspace uuid,p_x text,p_view jsonb,p_started timestamptz)
returns jsonb language plpgsql set search_path='' as $$
declare c jsonb; logs jsonb:='[]';
begin
 update public.onboarding_signals set deck=case when (p_view->>'append')::boolean then p_view->'deck' else deck end,
   deck_niche=p_view->>'niche',
   deck_status=case when (p_view->>'preservePreparation')::boolean then deck_status else p_view->>'status' end,
   deck_code=case when (p_view->>'preservePreparation')::boolean and deck_status='active' then deck_code else p_view->>'code' end
  where workspace_id=p_workspace and x_user_id=p_x and jsonb_array_length(deck)<6 and completed_at is null;
 if not found then return logs; end if;
 if (p_view->>'append')::boolean and jsonb_array_length(p_view->'deck')=6 then
  logs:=jsonb_build_array(private.onboarding_deck_issue(p_view->'deck',p_started));
 end if;
 if (p_view->>'selectionReady')::boolean then
  for c in select value->'author' from jsonb_array_elements(coalesce(p_view->'cards','[]'::jsonb)) loop
   if c->>'id'=p_x then continue; end if;
   insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile,sources)
    values(p_workspace,p_x,c->>'id',c,array['pool']) on conflict(workspace_id,x_user_id,creator_id) do update
    set sources=array(select distinct s from unnest(onboarding_creator_candidates.sources||array['pool']) s order by s);
  end loop;
 end if;
 return logs;
end $$;
revoke all on function private.onboarding_deck_persist(uuid,text,jsonb,timestamptz) from public,anon,authenticated,service_role;

create or replace function public.onboarding_pool_job(p_niche text,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_pool_claims%rowtype; c jsonb; waiting jsonb := '[]'; w record;
 view jsonb; item jsonb; run public.onboarding_signals%rowtype; scoped boolean:=p_data ? 'p_user';
 issue_logs jsonb:='[]'; issue_started timestamptz:=clock_timestamp();
begin
 if p_action in ('budget_configure','budget_read','budget_reserve','budget_sent','budget_unsent','budget_finish','inventory','seed_export',
  'labels_claim','labels_finish','labels_release','permit_claim','permit_release') then
  return private.onboarding_pool_control(p_niche,p_action,p_token,p_data);
 end if;
 if p_action='view' then
  if not scoped then return private.onboarding_pool_view(case when p_niche is null then '{}'::text[] else array[p_niche] end,false,'[]'::jsonb,6); end if;
  select s.* into run from public.workspaces ws join public.projects p on p.workspace_id=ws.id
   join public.social_accounts a on a.workspace_id=ws.id and a.platform='x' and a.disconnected_at is null
   left join public.onboarding_signals s on s.workspace_id=ws.id and s.x_user_id=p_data->>'p_x' and s.project_id=p.id
   where ws.id=(p_data->>'p_workspace')::uuid and ws.owner_id=(p_data->>'p_user')::uuid
    and p.id=(p_data->>'p_project')::uuid and a.meta->>'xUserId'=p_data->>'p_x' and length(p_data->>'p_x')>0;
  if not found then raise exception 'onboarding_not_connected'; end if;
  if run.workspace_id is null then return jsonb_build_object('cards','[]'::jsonb,'deck','[]'::jsonb,'target',null,'status','pending','code',null,'selectionReady',false,'niche',null); end if;
  return private.onboarding_deck_view(run,false);
 end if;
 if scoped then perform private.assert_onboarding_scope((p_data->>'p_user')::uuid,(p_data->>'p_workspace')::uuid,(p_data->>'p_project')::uuid,p_data->>'p_x'); end if;
 if p_niche is null or p_niche not in ('artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes')
 then raise exception 'onboarding_invalid_niche'; end if;
 insert into public.onboarding_pool_claims(niche) values(p_niche) on conflict do nothing;
 select * into r from public.onboarding_pool_claims where niche=p_niche for update;
 if p_action='claim' then
  if scoped then
   select * into run from public.onboarding_signals where workspace_id=(p_data->>'p_workspace')::uuid and x_user_id=p_data->>'p_x' for update;
   if not found then raise exception 'onboarding_not_started'; end if;
   if run.project_id<>(p_data->>'p_project')::uuid then raise exception 'onboarding_project_changed'; end if;
   view:=private.onboarding_deck_view(run,false);
   if jsonb_array_length(run.deck)>=6 or run.completed_at is not null or view->>'status'='ready' then return jsonb_build_object('claimed',false,'status','ready'); end if;
   if view->>'target' is distinct from p_niche or view->>'code'='storage_unavailable' then return jsonb_build_object('claimed',false,'status',view->>'status'); end if;
  end if;
  if r.status='active' and r.deadline_at>clock_timestamp() then return jsonb_build_object('claimed',false,'status','active'); end if;
  if scoped and (r.status in ('empty','unavailable') or (r.status='active' and (r.deadline_at is null or r.deadline_at<=clock_timestamp())))
   and not coalesce((p_data->>'retry')::boolean,false) then return jsonb_build_object('claimed',false,'status',view->>'status'); end if;
  if not scoped and p_data->>'mode'='demand' and private.onboarding_pool_view(array[p_niche],false,'[]'::jsonb,6)->>'status'='ready' then return jsonb_build_object('claimed',false,'status','ready'); end if;
  if r.checkpoint->>'budgetId' is not null and p_data->>'budgetId' is not null and r.checkpoint->>'budgetId'<>p_data->>'budgetId' then raise exception 'onboarding_budget_identity_changed'; end if;
  update public.onboarding_pool_claims set status='active',token=gen_random_uuid(),
   deadline_at=clock_timestamp()+least(300000,greatest(1,coalesce((p_data->>'budgetMs')::integer,300000)))*interval '1 millisecond',code=null,
   checkpoint=r.checkpoint||case when p_data->>'budgetId' is null then '{}'::jsonb else jsonb_build_object('budgetId',p_data->>'budgetId') end
   where niche=p_niche returning * into r;
  return jsonb_build_object('claimed',true,'token',r.token,'checkpoint',r.checkpoint);
 end if;
 if r.status<>'active' or r.token is distinct from p_token or r.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
 if p_action='live' then return jsonb_build_object('live',true,'remainingMs',floor(extract(epoch from (r.deadline_at-clock_timestamp()))*1000)); end if;
 if p_action='checkpoint' then
  if r.checkpoint->>'budgetId' is not null and p_data->>'budgetId' is distinct from r.checkpoint->>'budgetId' then raise exception 'onboarding_budget_identity_changed'; end if;
  update public.onboarding_pool_claims set checkpoint=p_data,updated_at=clock_timestamp() where niche=p_niche;
 elsif p_action='finish' then
  perform 1 from public.onboarding_seed_posts where niche=p_niche order by post_id for update;
  for w in select workspace_id,x_user_id from public.onboarding_signals where jsonb_array_length(deck)<6 and completed_at is null order by workspace_id,x_user_id for update loop
   waiting:=waiting||jsonb_build_array(jsonb_build_object('workspace',w.workspace_id,'x',w.x_user_id));
  end loop;
  if r.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
  if p_data->>'status' in ('ready','empty') then
   for c in select value from jsonb_array_elements(coalesce(p_data->'cards','[]')) loop
    if not private.onboarding_label_current(c) then raise exception 'onboarding_invalid_classification'; end if;
    insert into public.onboarding_seed_posts(niche,post_id,card) values(p_niche,c->>'postId',c) on conflict(niche,post_id) do update set card=excluded.card;
   end loop;
  end if;
  update public.onboarding_pool_claims set status=p_data->>'status',code=p_data->>'code',updated_at=clock_timestamp() where niche=p_niche;
  for item in select value from jsonb_array_elements(waiting) loop
   select * into run from public.onboarding_signals where workspace_id=(item->>'workspace')::uuid and x_user_id=item->>'x';
   if jsonb_array_length(run.deck)>=6 or run.completed_at is not null then continue; end if;
   view:=private.onboarding_deck_view(run,false);
   if not (view->>'selectionReady')::boolean then continue; end if;
   if jsonb_array_length(view->'niches')>0 and not (view->'niches' ? p_niche) then continue; end if;
   issue_logs:=issue_logs||private.onboarding_deck_persist((item->>'workspace')::uuid,item->>'x',view,issue_started);
  end loop;
 else raise exception 'onboarding_invalid_action'; end if;
 return jsonb_build_object('live',true,'deckIssues',issue_logs);
end $$;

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
  or p_data->>'corpusVersion' is distinct from v or jsonb_typeof(p_data->'text') is distinct from 'string' or length(p_data->>'text') not between 1 and 500 then
  return jsonb_build_object('live',false);
 end if;
 update public.onboarding_signals set profile_draft=jsonb_build_object('text',p_data->>'text','status','ready','code',null,'corpusVersion',v,'generatedAt',clock_timestamp())
  where workspace_id=p_workspace and x_user_id=p_x;
 return jsonb_build_object('live',true);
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
   where workspace_id=p_workspace and x_user_id=p_x returning * into r;
  if jsonb_array_length(r.deck)<6 and r.completed_at is null then
   issue_logs:=issue_logs||private.onboarding_deck_persist(p_workspace,p_x,private.onboarding_deck_view(r,false),issue_started);
  end if;
 elsif p_action='draft_admit' and b='final' then
  if r.profile_state<>'pending' then return jsonb_build_object('live',true,'context',ctx); end if;
  if r.final_interests is null then return jsonb_build_object('live',false); end if;
  if r.profile_draft->>'status' in ('ready','empty') then return jsonb_build_object('live',true,'context',ctx); end if;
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
 return jsonb_build_object('live',true,'deckIssues',issue_logs);
end $$;

create or replace function public.onboarding_mutate(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype; cards jsonb; c jsonb; ids text[]; fact_result jsonb; view jsonb; fallback boolean;
 issue_logs jsonb:='[]'; issue_started timestamptz:=clock_timestamp();
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 if p_action='init' then
  insert into public.onboarding_signals(workspace_id,x_user_id,project_id) values(p_workspace,p_x,p_project) on conflict do nothing;
 end if;
 select * into r from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x for update;
 if not found then raise exception 'onboarding_not_started'; end if;
 if r.project_id<>p_project then raise exception 'onboarding_project_changed'; end if;
 if p_action in ('init','deal') and jsonb_array_length(r.deck)<6 and r.completed_at is null then
  if p_action='init' and coalesce((p_data->>'retry')::boolean,false)
   and r.deck_status='unavailable' and r.deck_code='storage_unavailable' then
   update public.onboarding_signals set deck_status='empty',deck_code=null where workspace_id=p_workspace and x_user_id=p_x returning * into r;
  end if;
  fallback:=p_action='deal' and p_data->>'deckPreparation'='settled' and r.evidence_status='unavailable';
  view:=private.onboarding_deck_view(r,fallback);
  if p_action='deal' and p_data->>'deckPreparation'='settled' and (
   (p_data->>'dnaToken' is not null and p_data->>'dnaToken'=r.evidence_token::text and r.evidence_deadline_at>clock_timestamp())
   or (p_data->>'dnaToken' is null and (view->>'selectionReady')::boolean)) then
   if r.deck_status='active' then
    update public.onboarding_signals set deck_status='empty' where workspace_id=p_workspace and x_user_id=p_x returning * into r;
   end if;
   view:=private.onboarding_deck_view(r,fallback);
  end if;
  if p_action='deal' and p_data->>'code'='storage_unavailable' and view->>'status'<>'ready' then
   view:=view||jsonb_build_object('status','unavailable','code','storage_unavailable','preservePreparation',false,'append',false);
  end if;
  issue_logs:=issue_logs||private.onboarding_deck_persist(p_workspace,p_x,view,issue_started);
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
 return coalesce(fact_result,jsonb_build_object('ok',true))||jsonb_build_object('deckIssues',issue_logs);
end $$;
