
alter table public.post_library_samples add column if not exists author_x_id text;

drop function private.onboarding_pool_control(text,text,uuid,jsonb);
drop function private.onboarding_pool_admitted(jsonb);
drop function private.onboarding_label_current(jsonb);
drop function private.onboarding_pool_view(text[],boolean,jsonb,integer);

create or replace function private.onboarding_pool_inventory(p_niche text) returns integer language sql stable set search_path='' as $$
 select count(distinct x_post_id)::integer from public.post_library_samples
 where niche=p_niche and status='approved' and length(coalesce(author_x_id,''))>0 and length(coalesce(author_handle,''))>0
$$;
revoke all on function private.onboarding_pool_inventory(text) from public,anon,authenticated,service_role;

create function private.onboarding_library_card(s public.post_library_samples)
returns jsonb language sql immutable set search_path='' as $$
 select jsonb_build_object('postId',s.x_post_id,'text',s.text,'niche',s.niche,'format',s.format,
  'permalink','https://x.com/'||s.author_handle||'/status/'||s.x_post_id,
  'author',jsonb_build_object('id',s.author_x_id,'name',s.author_handle,'handle',s.author_handle,'avatarUrl',null,'bio',null))
$$;
revoke all on function private.onboarding_library_card(public.post_library_samples) from public,anon,authenticated,service_role;

create function private.onboarding_pool_view(p_niches text[],p_scoped boolean,p_issued jsonb,p_slots integer)
returns jsonb language plpgsql set search_path='' as $$
declare
 topics text[] := array['artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','science','career'];
 formats text[] := array['curated_resource_list','before_after','numbered_list','question_hook','motivational_imperative','framework','contrarian_take','quote_attribution','story_arc','observation'];
 scope_niches text[];
 niche_cards jsonb; global_cards jsonb; cards jsonb; deck jsonb := '[]'; c jsonb;
 ex_ids text[] := '{}'; ex_authors text[] := '{}';
 used_ids text[] := '{}'; used_topics text[] := '{}'; used_formats text[] := '{}'; used_authors text[] := '{}';
begin
 if not coalesce(p_niches <@ topics,false) then raise exception 'onboarding_invalid_niche'; end if;
 if p_slots is null or p_slots<1 or jsonb_typeof(p_issued) is distinct from 'array' or jsonb_array_length(p_issued)+p_slots>6 then raise exception 'onboarding_invalid_action'; end if;
 select coalesce(array_agg(value->>'postId'),'{}'::text[]),coalesce(array_agg(value->'author'->>'id'),'{}'::text[]),
  coalesce(array_agg(value->>'niche'),'{}'::text[]),coalesce(array_agg(value->>'format'),'{}'::text[])
  into ex_ids,ex_authors,used_topics,used_formats from jsonb_array_elements(p_issued);
 used_ids:=ex_ids; used_authors:=ex_authors;
 scope_niches:=case when cardinality(p_niches)=0 then topics else p_niches end;
 select coalesce(jsonb_agg(card),'[]'::jsonb) into niche_cards from (
  select private.onboarding_library_card(s) as card from public.post_library_samples s
  where s.status='approved' and s.niche=any(scope_niches) and s.format=any(formats) and length(s.text)>=60
   and length(coalesce(s.author_x_id,''))>0 and length(coalesce(s.author_handle,''))>0 and length(s.x_post_id)>0
   and not (s.x_post_id=any(ex_ids)) and not (coalesce(s.author_x_id,'')=any(ex_authors))
  order by random() limit 200) x;
 select coalesce(jsonb_agg(card),'[]'::jsonb) into global_cards from (
  select private.onboarding_library_card(s) as card from public.post_library_samples s
  where s.status='approved' and s.format=any(formats) and length(s.text)>=60
   and length(coalesce(s.author_x_id,''))>0 and length(coalesce(s.author_handle,''))>0 and length(s.x_post_id)>0
   and not (s.x_post_id=any(ex_ids)) and not (coalesce(s.author_x_id,'')=any(ex_authors))
  order by random() limit 200) x;
 cards:=niche_cards||global_cards;
 for i in 1..p_slots loop
  select value into c from jsonb_array_elements(cards)
  where not (value->>'postId'=any(used_ids)) and not (value->'author'->>'id'=any(used_authors))
  order by (value->>'niche'=any(scope_niches)) desc,(value->>'niche'=any(used_topics)),(value->>'format'=any(used_formats)),random() limit 1;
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
 return jsonb_build_object('cards',cards,'deck','[]'::jsonb,'target',null,'status','empty','code','insufficient_pool');
end $$;
revoke all on function private.onboarding_pool_view(text[],boolean,jsonb,integer) from public,anon,authenticated,service_role;

create or replace function private.onboarding_deck_view(p_run public.onboarding_signals,p_fallback boolean)
returns jsonb language plpgsql set search_path='' as $$
declare
 topics text[] := array['artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','science','career'];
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

create or replace function public.onboarding_pool_job(p_niche text,p_action text,p_token uuid default null,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare run public.onboarding_signals%rowtype; scoped boolean:=p_data ? 'p_user';
begin
 if p_action<>'view' then raise exception 'onboarding_invalid_action'; end if;
 if not scoped then return private.onboarding_pool_view(case when p_niche is null then '{}'::text[] else array[p_niche] end,false,'[]'::jsonb,6); end if;
 select s.* into run from public.workspaces ws join public.projects p on p.workspace_id=ws.id
  join public.social_accounts a on a.workspace_id=ws.id and a.platform='x' and a.disconnected_at is null
  left join public.onboarding_signals s on s.workspace_id=ws.id and s.x_user_id=p_data->>'p_x' and s.project_id=p.id
  where ws.id=(p_data->>'p_workspace')::uuid and ws.owner_id=(p_data->>'p_user')::uuid
   and p.id=(p_data->>'p_project')::uuid and a.meta->>'xUserId'=p_data->>'p_x' and length(p_data->>'p_x')>0;
 if not found then raise exception 'onboarding_not_connected'; end if;
 if run.workspace_id is null then return jsonb_build_object('cards','[]'::jsonb,'deck','[]'::jsonb,'target',null,'status','pending','code',null,'selectionReady',false,'niche',null); end if;
 return private.onboarding_deck_view(run,false);
end $$;
