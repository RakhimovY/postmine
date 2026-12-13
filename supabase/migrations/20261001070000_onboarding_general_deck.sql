create index onboarding_seed_posts_format_idx
 on public.onboarding_seed_posts(niche,(card->>'format'),post_id);

create function private.onboarding_pool_view(p_niche text)
returns jsonb language plpgsql set search_path='' as $$
declare
 topics text[] := array['artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes'];
 formats text[] := array['curated_resource_list','before_after','numbered_list','question_hook','motivational_imperative','framework','contrarian_take','quote_attribution','story_arc','observation'];
 candidates jsonb; cards jsonb; deck jsonb := '[]'; c jsonb;
 used_ids text[] := '{}'; used_topics text[] := '{}'; used_formats text[] := '{}'; used_authors text[] := '{}';
 target text; claim public.onboarding_pool_claims%rowtype; state text; code text;
begin
 if p_niche is not null and not (p_niche=any(topics)) then raise exception 'onboarding_invalid_niche'; end if;
 select coalesce(jsonb_agg(s.card order by t.ord,f.ord,s.post_id),'[]'::jsonb) into candidates
 from unnest(topics) with ordinality t(niche,ord)
 cross join unnest(formats) with ordinality f(format,ord)
 cross join lateral (
  select post_id,card from public.onboarding_seed_posts
  where niche=t.niche and card->>'format'=f.format order by post_id limit 6
 ) s where p_niche is null or t.niche=p_niche;
 select coalesce(jsonb_agg(card order by array_position(topics,card->>'niche'),array_position(formats,card->>'format'),card->>'postId'),'[]'::jsonb) into cards
 from (
  select distinct on (value->>'postId') value as card from jsonb_array_elements(candidates)
  order by value->>'postId',array_position(topics,value->>'niche'),array_position(formats,value->>'format')
 ) unique_cards;
 for i in 1..6 loop
  select value into c from jsonb_array_elements(cards)
  where not (value->>'postId'=any(used_ids))
  order by (value->>'niche'=any(used_topics)),(value->>'format'=any(used_formats)),
   (value->'author'->>'id'=any(used_authors)),array_position(topics,value->>'niche'),
   array_position(formats,value->>'format'),value->>'postId' limit 1;
  exit when not found;
  deck := deck || jsonb_build_array(c);
  used_ids := array_append(used_ids,c->>'postId');
  used_topics := array_append(used_topics,c->>'niche');
  used_formats := array_append(used_formats,c->>'format');
  used_authors := array_append(used_authors,c->'author'->>'id');
 end loop;
 if jsonb_array_length(deck)=6 then
  return jsonb_build_object('cards',cards,'deck',deck,'target',null,'status','ready','code',null);
 end if;
 deck := '[]';
 if p_niche is not null then target := p_niche;
 else
  select t.niche into target from unnest(topics) with ordinality t(niche,ord)
  cross join lateral (
   select count(distinct value->>'postId') as posts,count(distinct value->>'format') as styles,
    count(distinct value->'author'->>'id') as authors
   from jsonb_array_elements(candidates) where value->>'niche'=t.niche
  ) stock order by stock.posts,stock.styles,stock.authors,t.ord limit 1;
 end if;
 select * into claim from public.onboarding_pool_claims
 where (p_niche is not null and niche=p_niche) or (p_niche is null and niche=any(topics))
 order by (status='active' and deadline_at>clock_timestamp()) desc,updated_at desc,array_position(topics,niche) limit 1;
 if claim.status='active' then
  state := case when claim.deadline_at>clock_timestamp() then 'active' else 'unavailable' end;
  code := case when state='active' then null else 'deadline_exceeded' end;
 elsif claim.status='unavailable' then state := 'unavailable'; code := claim.code;
 elsif claim.status is null or claim.status='pending' then state := 'pending'; code := null;
 else state := 'empty'; code := 'insufficient_pool'; end if;
 return jsonb_build_object('cards',cards,'deck',deck,'target',target,'status',state,'code',code);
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
   checkpoint=case when r.status in ('unavailable','active') then r.checkpoint else '{}'::jsonb end
   where niche=p_niche returning * into r;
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
   waiting := waiting || jsonb_build_array(jsonb_build_object('workspace',w.workspace_id,'x',w.x_user_id,'niche',w.niche));
  end loop;
  if r.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
  if p_data->>'status' in ('ready','empty') then
   for c in select value from jsonb_array_elements(p_data->'cards') loop
    insert into public.onboarding_seed_posts(niche,post_id,card) values(p_niche,c->>'postId',c)
     on conflict(niche,post_id) do update set card=excluded.card;
   end loop;
  end if;
  update public.onboarding_pool_claims set status=p_data->>'status',code=p_data->>'code',updated_at=clock_timestamp() where niche=p_niche;
  if jsonb_array_length(waiting)>0 then
   known_view := private.onboarding_pool_view(p_niche);
   if exists(select 1 from jsonb_array_elements(waiting) where value->>'niche' is null) then
    general_view := private.onboarding_pool_view(null);
   end if;
   for item in select value from jsonb_array_elements(waiting) loop
    view := case when item->>'niche' is null then general_view else known_view end;
    update public.onboarding_signals set
     deck=case when jsonb_array_length(view->'deck')=6 then view->'deck' else deck end,
     deck_niche=item->>'niche',deck_status=view->>'status',deck_code=view->>'code'
     where workspace_id=(item->>'workspace')::uuid and x_user_id=item->>'x' and jsonb_array_length(deck)=0 and completed_at is null;
   end loop;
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
   niche := r.evidence->'niches'->>0;
   view := private.onboarding_pool_view(niche);
   if jsonb_array_length(view->'deck')=6 then
    update public.onboarding_signals set deck=view->'deck',deck_niche=niche,deck_status='ready',deck_code=null where workspace_id=p_workspace and x_user_id=p_x;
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
  update public.onboarding_signals set votes=jsonb_set(votes,array[c->>'postId'],jsonb_build_object('postId',c->>'postId','liked',(p_data->>'liked')::boolean,'format',c->>'format','niche',c->>'niche'))
   where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='profile' then
  if length(btrim(p_data->>'aboutMe')) not between 1 and 500 then raise exception 'onboarding_invalid_profile'; end if;
  select public.patch_project_profile_with_markers(p_project,p_workspace,'{}'::jsonb,array['about_me'],false,btrim(p_data->>'aboutMe'),p_user,'profile_edit') into fact_result;
  update public.onboarding_signals set profile_confirmed=true where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='selection' then
  if r.completed_at is not null then raise exception 'onboarding_completed'; end if;
  select array_agg(value) into ids from jsonb_array_elements_text(p_data->'creatorIds');
  if coalesce(cardinality(ids),0)>3 or coalesce(cardinality(ids),0)<>(select count(distinct value) from unnest(ids) value) then raise exception 'onboarding_invalid_creators'; end if;
  select coalesce(jsonb_agg(profile order by array_position(ids,creator_id)),'[]'::jsonb) into cards from public.onboarding_creator_candidates
   where workspace_id=p_workspace and x_user_id=p_x and creator_id=any(ids);
  if jsonb_array_length(cards)<>coalesce(cardinality(ids),0) then raise exception 'onboarding_unknown_creator'; end if;
  if cards is distinct from r.selected_creators then
   update public.onboarding_signals set selected_creators=cards,selection_version=gen_random_uuid() where workspace_id=p_workspace and x_user_id=p_x;
  end if;
 elsif p_action='search_results' then
  for c in select value from jsonb_array_elements(p_data->'candidates') loop
   insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile)
    values(p_workspace,p_x,c->>'id',c) on conflict(workspace_id,x_user_id,creator_id) do update set profile=excluded.profile;
  end loop;
  update public.onboarding_signals set creator_search_usage=creator_search_usage || coalesce(p_data->'usage','[]'::jsonb) where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='complete' then
  if (select count(*) from jsonb_object_keys(r.votes))<>6 or not r.profile_confirmed then raise exception 'onboarding_incomplete'; end if;
  update public.onboarding_signals set completed_at=coalesce(completed_at,clock_timestamp()) where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action not in ('init','deal') then raise exception 'onboarding_invalid_action'; end if;
 return coalesce(fact_result,jsonb_build_object('ok',true));
end $$;
