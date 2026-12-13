create table public.onboarding_seed_posts (
  niche text not null, post_id text not null, card jsonb not null,
  primary key (niche, post_id),
  check (card->>'postId' = post_id and card->>'niche' = niche)
);
create table public.onboarding_pool_claims (
  niche text primary key,
  status text not null default 'pending' check (status in ('pending','active','ready','empty','unavailable')),
  token uuid, deadline_at timestamptz, checkpoint jsonb not null default '{}', code text,
  updated_at timestamptz not null default clock_timestamp()
);
create table public.onboarding_signals (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  x_user_id text not null check (length(x_user_id)>0),
  project_id uuid not null references public.projects(id) on delete cascade,
  deck jsonb not null default '[]', deck_niche text,
  deck_status text not null default 'pending', deck_code text,
  votes jsonb not null default '{}', profile_confirmed boolean not null default false,
  selected_creators jsonb not null default '[]', selection_version uuid not null default gen_random_uuid(),
  completed_at timestamptz,
  evidence_status text not null default 'pending' check (evidence_status in ('pending','active','ready','unavailable')),
  evidence_token uuid, evidence_deadline_at timestamptz, evidence_checkpoint jsonb not null default '{}',
  evidence jsonb, evidence_code text,
  creator_search_usage jsonb not null default '[]',
  primary key (workspace_id,x_user_id), check (jsonb_array_length(deck) in (0,6)),
  check (jsonb_array_length(selected_creators)<=3)
);
create table public.onboarding_creator_insights (
  workspace_id uuid not null, x_user_id text not null, creator_id text not null,
  selection_version uuid not null, creator jsonb not null,
  status text not null default 'pending' check (status in ('pending','active','ready','partial','empty','unavailable')),
  token uuid, deadline_at timestamptz, checkpoint jsonb not null default '{}',
  insights jsonb, usable_post_count integer not null default 0, pages integer not null default 0,
  code text, analyzed_at timestamptz,
  primary key (workspace_id,x_user_id,creator_id),
  foreign key (workspace_id,x_user_id) references public.onboarding_signals on delete cascade
);
create table public.onboarding_creator_candidates (
  workspace_id uuid not null, x_user_id text not null, creator_id text not null, profile jsonb not null,
  primary key (workspace_id,x_user_id,creator_id),
  foreign key (workspace_id,x_user_id) references public.onboarding_signals on delete cascade
);

alter table public.onboarding_seed_posts enable row level security;
alter table public.onboarding_pool_claims enable row level security;
alter table public.onboarding_signals enable row level security;
alter table public.onboarding_creator_insights enable row level security;
alter table public.onboarding_creator_candidates enable row level security;
create policy onboarding_signals_owner on public.onboarding_signals for select to authenticated
 using (exists(select 1 from public.workspaces w where w.id=workspace_id and w.owner_id=auth.uid()));
create policy onboarding_insights_owner on public.onboarding_creator_insights for select to authenticated
 using (exists(select 1 from public.workspaces w where w.id=workspace_id and w.owner_id=auth.uid()));
create policy onboarding_candidates_owner on public.onboarding_creator_candidates for select to authenticated
 using (exists(select 1 from public.workspaces w where w.id=workspace_id and w.owner_id=auth.uid()));
revoke all on public.onboarding_seed_posts, public.onboarding_pool_claims, public.onboarding_signals,
 public.onboarding_creator_insights, public.onboarding_creator_candidates from anon,authenticated;
grant select on public.onboarding_signals, public.onboarding_creator_insights, public.onboarding_creator_candidates to authenticated;
grant all on public.onboarding_seed_posts, public.onboarding_pool_claims, public.onboarding_signals,
 public.onboarding_creator_insights, public.onboarding_creator_candidates to service_role;

create function private.assert_onboarding_scope(p_user uuid,p_workspace uuid,p_project uuid,p_x text)
returns void language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.workspaces w join public.projects p on p.workspace_id=w.id
  join public.social_accounts a on a.workspace_id=w.id and a.platform='x' and a.disconnected_at is null
  where w.id=p_workspace and w.owner_id=p_user and p.id=p_project and a.meta->>'xUserId'=p_x and length(p_x)>0
  for share of w,p,a;
 if not found then raise exception 'onboarding_not_connected'; end if;
end $$;
revoke all on function private.assert_onboarding_scope(uuid,uuid,uuid,text) from public,anon,authenticated;

create function public.onboarding_pool_job(p_niche text,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_pool_claims%rowtype; c jsonb; deck_cards jsonb; waiting jsonb := '[]'; w record;
begin
 if p_niche not in ('artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes')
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
 if r.status<>'active' or r.token is distinct from p_token or r.deadline_at<=clock_timestamp() then
  return jsonb_build_object('live',false);
 end if;
 if p_action='live' then return jsonb_build_object('live',true,'remainingMs',floor(extract(epoch from (r.deadline_at-clock_timestamp()))*1000)); end if;
 if p_action='checkpoint' then update public.onboarding_pool_claims set checkpoint=p_data,updated_at=clock_timestamp() where niche=p_niche;
 elsif p_action='finish' then
  perform 1 from public.onboarding_seed_posts where niche=p_niche order by post_id for update;
  for w in select workspace_id,x_user_id from public.onboarding_signals where deck_niche=p_niche and jsonb_array_length(deck)=0 and completed_at is null order by workspace_id,x_user_id for update loop
   waiting := waiting || jsonb_build_array(jsonb_build_object('workspace',w.workspace_id,'x',w.x_user_id));
  end loop;
  if r.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
  if p_data->>'status' in ('ready','empty') then
   for c in select value from jsonb_array_elements(p_data->'cards') loop
    insert into public.onboarding_seed_posts(niche,post_id,card) values(p_niche,c->>'postId',c)
     on conflict(niche,post_id) do update set card=excluded.card;
   end loop;
  end if;
  update public.onboarding_pool_claims set status=p_data->>'status',code=p_data->>'code',updated_at=clock_timestamp() where niche=p_niche;
  select jsonb_agg(card order by post_id) into deck_cards from (
   select post_id,card from public.onboarding_seed_posts where niche=p_niche order by post_id limit 6
  ) available;
  update public.onboarding_signals set
   deck=case when jsonb_array_length(deck_cards)=6 then deck_cards else deck end,
   deck_status=case when jsonb_array_length(deck_cards)=6 then 'ready' else p_data->>'status' end,
   deck_code=case when jsonb_array_length(deck_cards)=6 then null else p_data->>'code' end
   where exists(select 1 from jsonb_array_elements(waiting) item where item->>'workspace'=workspace_id::text and item->>'x'=x_user_id);
 else raise exception 'onboarding_invalid_action'; end if;
 return jsonb_build_object('live',true);
end $$;
revoke all on function public.onboarding_pool_job(text,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.onboarding_pool_job(text,text,uuid,jsonb) to service_role;

create function public.onboarding_mutate(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype; cards jsonb; c jsonb; ids text[]; fact_result jsonb;
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 if p_action='init' then
  insert into public.onboarding_signals(workspace_id,x_user_id,project_id) values(p_workspace,p_x,p_project) on conflict do nothing;
 end if;
 select * into r from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x for update;
 if not found then raise exception 'onboarding_not_started'; end if;
 if r.project_id<>p_project then raise exception 'onboarding_project_changed'; end if;
 if p_action in ('init','deal') and jsonb_array_length(r.deck)=0 and r.completed_at is null then
  select jsonb_agg(card order by post_id) into cards from (
   select post_id,card from public.onboarding_seed_posts where niche=p_data->>'niche' order by post_id limit 6
  ) s;
  if coalesce(jsonb_array_length(cards),0)=6 then
   update public.onboarding_signals set deck=cards,deck_niche=p_data->>'niche',deck_status='ready',deck_code=null where workspace_id=p_workspace and x_user_id=p_x;
  elsif p_action='deal' then
   update public.onboarding_signals set deck_niche=p_data->>'niche',deck_status=coalesce(p_data->>'status','active'),deck_code=p_data->>'code' where workspace_id=p_workspace and x_user_id=p_x;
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
revoke all on function public.onboarding_mutate(uuid,uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.onboarding_mutate(uuid,uuid,uuid,text,text,jsonb) to service_role;

create function public.onboarding_evidence_job(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype;
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 select * into r from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x and project_id=p_project for update;
 if not found then raise exception 'onboarding_not_started'; end if;
 if p_action='claim' then
  if r.evidence_status='ready' or r.completed_at is not null or (r.evidence_status='active' and r.evidence_deadline_at>clock_timestamp()) then return jsonb_build_object('claimed',false); end if;
  update public.onboarding_signals set evidence_status='active',evidence_code=null,evidence_token=gen_random_uuid(),evidence_deadline_at=clock_timestamp()+least(300000,greatest(1,coalesce((p_data->>'budgetMs')::integer,300000)))*interval '1 millisecond'
   where workspace_id=p_workspace and x_user_id=p_x returning * into r;
  return jsonb_build_object('claimed',true,'token',r.evidence_token,'checkpoint',r.evidence_checkpoint);
 end if;
 if r.evidence_status<>'active' or r.evidence_token is distinct from p_token or r.evidence_deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
 if p_action='live' then return jsonb_build_object('live',true,'remainingMs',floor(extract(epoch from (r.evidence_deadline_at-clock_timestamp()))*1000)); end if;
 if p_action='checkpoint' then update public.onboarding_signals set evidence_checkpoint=p_data where workspace_id=p_workspace and x_user_id=p_x;
 elsif p_action='finish' then
  update public.onboarding_signals set evidence_status=p_data->>'status',evidence_code=p_data->>'code',evidence=coalesce(p_data->'result',evidence)
   where workspace_id=p_workspace and x_user_id=p_x;
 else raise exception 'onboarding_invalid_action'; end if;
 return jsonb_build_object('live',true);
end $$;
revoke all on function public.onboarding_evidence_job(uuid,uuid,uuid,text,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.onboarding_evidence_job(uuid,uuid,uuid,text,text,uuid,jsonb) to service_role;

create function public.onboarding_creator_job(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_creator text,p_version uuid,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_creator_insights%rowtype; s public.onboarding_signals%rowtype; c jsonb;
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 select * into s from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x and project_id=p_project for update;
 select value into c from jsonb_array_elements(s.selected_creators) where value->>'id'=p_creator;
 if s.completed_at is null or s.selection_version is distinct from p_version or c is null then return jsonb_build_object('live',false,'claimed',false); end if;
 if p_action='claim' then
  insert into public.onboarding_creator_insights(workspace_id,x_user_id,creator_id,selection_version,creator)
   values(p_workspace,p_x,p_creator,p_version,c) on conflict do nothing;
 end if;
 select * into r from public.onboarding_creator_insights where workspace_id=p_workspace and x_user_id=p_x and creator_id=p_creator for update;
 if not found then return jsonb_build_object('live',false); end if;
 if p_action='claim' then
  if r.status='ready' or (r.status='partial' and r.insights is not null and r.code='limited_original_posts') or (r.status='active' and r.deadline_at>clock_timestamp()) then return jsonb_build_object('claimed',false); end if;
  update public.onboarding_creator_insights set status='active',code=null,token=gen_random_uuid(),deadline_at=clock_timestamp()+least(300000,greatest(1,coalesce((p_data->>'budgetMs')::integer,300000)))*interval '1 millisecond',selection_version=p_version,creator=c
   where workspace_id=p_workspace and x_user_id=p_x and creator_id=p_creator returning * into r;
  return jsonb_build_object('claimed',true,'token',r.token,'checkpoint',r.checkpoint);
 end if;
 if r.status<>'active' or r.token is distinct from p_token or r.selection_version is distinct from p_version or r.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
 if p_action='live' then return jsonb_build_object('live',true,'remainingMs',floor(extract(epoch from (r.deadline_at-clock_timestamp()))*1000)); end if;
 if p_action='checkpoint' then
  update public.onboarding_creator_insights set checkpoint=p_data,pages=coalesce((p_data->>'pages')::integer,0),usable_post_count=coalesce(jsonb_array_length(p_data->'posts'),0)
   where workspace_id=p_workspace and x_user_id=p_x and creator_id=p_creator;
 elsif p_action='finish' then
  update public.onboarding_creator_insights set status=p_data->>'status',code=p_data->>'code',insights=coalesce(p_data->'insights',insights),analyzed_at=clock_timestamp()
   where workspace_id=p_workspace and x_user_id=p_x and creator_id=p_creator;
 else raise exception 'onboarding_invalid_action'; end if;
 return jsonb_build_object('live',true);
end $$;
revoke all on function public.onboarding_creator_job(uuid,uuid,uuid,text,text,uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.onboarding_creator_job(uuid,uuid,uuid,text,text,uuid,text,uuid,jsonb) to service_role;
