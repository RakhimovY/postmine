create table private.onboarding_pool_policy (
 singleton boolean primary key default true check (singleton), rules_version text not null,
 budget_id uuid
);
create table private.onboarding_pool_labels (
 post_id text not null, text_hash text not null, rules_version text not null,
 status text not null check (status in ('active','admitted','rejected')),
 label jsonb, owner_token uuid, deadline_at timestamptz, classified_at timestamptz,
 primary key(post_id,text_hash,rules_version),
 check ((status='active' and owner_token is not null and deadline_at is not null and label is null)
   or (status in ('admitted','rejected') and label is not null and owner_token is null and deadline_at is null))
);
create table private.onboarding_pool_permits (
 slot integer primary key check (slot between 1 and 6), owner_token uuid, deadline_at timestamptz
);
insert into private.onboarding_pool_permits(slot) select generate_series(1,6);
create table private.onboarding_pool_budgets (
 budget_id uuid primary key, max_usd numeric not null check (max_usd>0),
 max_requests integer not null check (max_requests>0), reserved_usd numeric not null default 0,
 reserved_requests integer not null default 0, created_at timestamptz not null default clock_timestamp(),
 check(reserved_usd between 0 and max_usd), check(reserved_requests between 0 and max_requests)
);
create table private.onboarding_pool_reservations (
 reservation_id uuid primary key default gen_random_uuid(), budget_id uuid not null references private.onboarding_pool_budgets,
 usd numeric not null check(usd>0), requests integer not null check(requests>0),
 state text not null default 'reserved' check(state in ('reserved','sent','unsent')),
 owner_token uuid not null, created_at timestamptz not null default clock_timestamp()
);
revoke all on private.onboarding_pool_policy,private.onboarding_pool_labels,private.onboarding_pool_permits,
 private.onboarding_pool_budgets,private.onboarding_pool_reservations from public,anon,authenticated,service_role;

create function private.onboarding_text_hash(p_text text) returns text language sql immutable strict set search_path='' as $$
 select encode(extensions.digest(convert_to(normalize(p_text,NFC),'UTF8'),'sha256'),'hex')
$$;
revoke all on function private.onboarding_text_hash(text) from public,anon,authenticated,service_role;
create function private.onboarding_label_current(p_card jsonb) returns boolean language sql stable set search_path='' as $$
 select exists(select 1 from private.onboarding_pool_labels l cross join private.onboarding_pool_policy p
  where l.post_id=p_card->>'postId' and l.text_hash=private.onboarding_text_hash(p_card->>'text')
   and l.rules_version=p.rules_version and l.status='admitted' and l.label->>'format'=p_card->>'format')
$$;
revoke all on function private.onboarding_label_current(jsonb) from public,anon,authenticated,service_role;

create table private.onboarding_pool_legacy_admissions (
 niche text not null, post_id text not null, text_hash text not null, format text not null,
 primary key(niche,post_id)
);
revoke all on private.onboarding_pool_legacy_admissions from public,anon,authenticated,service_role;
insert into private.onboarding_pool_legacy_admissions(niche,post_id,text_hash,format)
 select niche,post_id,private.onboarding_text_hash(card->>'text'),card->>'format'
 from public.onboarding_seed_posts
 where niche in ('artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes')
  and card->>'postId'=post_id and length(post_id)>0 and card->>'niche'=niche
  and card->>'format' in ('curated_resource_list','before_after','numbered_list','question_hook','motivational_imperative','framework','contrarian_take','quote_attribution','story_arc','observation')
  and jsonb_typeof(card->'text')='string' and length(card->>'text') between 60 and 450
  and length(card->'author'->>'id')>0 and length(card->'author'->>'name')>0
  and length(card->'author'->>'handle')>0 and length(card->>'permalink')>0;
create function private.onboarding_pool_admitted(p_card jsonb) returns boolean language sql stable set search_path='' as $$
 select private.onboarding_label_current(p_card) or (
  exists(select 1 from private.onboarding_pool_legacy_admissions a
   where a.niche=p_card->>'niche' and a.post_id=p_card->>'postId'
    and a.text_hash=private.onboarding_text_hash(p_card->>'text'))
  and not exists(select 1 from private.onboarding_pool_labels l
   where l.post_id=p_card->>'postId' and l.text_hash=private.onboarding_text_hash(p_card->>'text')
    and l.status in ('admitted','rejected')
    and (l.rules_version=(select rules_version from private.onboarding_pool_policy)
     or (l.status='rejected' and not exists(select 1 from private.onboarding_pool_policy)))))
$$;
revoke all on function private.onboarding_pool_admitted(jsonb) from public,anon,authenticated,service_role;

create function private.onboarding_pool_inventory(p_niche text) returns integer language sql stable set search_path='' as $$
 select count(distinct post_id)::integer from public.onboarding_seed_posts
 where niche=p_niche and private.onboarding_pool_admitted(card)
  and card->>'postId'=post_id and length(post_id)>0 and card->>'niche'=niche
  and card->>'format' in ('curated_resource_list','before_after','numbered_list','question_hook','motivational_imperative','framework','contrarian_take','quote_attribution','story_arc','observation')
  and jsonb_typeof(card->'text')='string' and length(card->>'text') between 60 and 450
  and length(card->'author'->>'id')>0 and length(card->'author'->>'name')>0
  and length(card->'author'->>'handle')>0 and length(card->>'permalink')>0
$$;
revoke all on function private.onboarding_pool_inventory(text) from public,anon,authenticated,service_role;
create function private.onboarding_deck_issue(p_deck jsonb,p_started timestamptz) returns jsonb language sql stable set search_path='' as $$
 select jsonb_build_object('nicheMix',(select jsonb_agg(jsonb_build_object('niche',niche,'count',n) order by niche)
  from (select value->>'niche' niche,count(*) n from jsonb_array_elements(p_deck) group by value->>'niche') mix),
  'poolCounts',(select jsonb_agg(jsonb_build_object('niche',niche,'count',private.onboarding_pool_inventory(niche)) order by niche)
   from (select distinct value->>'niche' niche from jsonb_array_elements(p_deck)) topics),
  'latency_ms',greatest(0,extract(epoch from (clock_timestamp()-p_started))*1000))
$$;
revoke all on function private.onboarding_deck_issue(jsonb,timestamptz) from public,anon,authenticated,service_role;

create function private.onboarding_pool_control(p_niche text,p_action text,p_token uuid,p_data jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
 b private.onboarding_pool_budgets%rowtype; q private.onboarding_pool_reservations%rowtype;
 j public.onboarding_pool_claims%rowtype; v_label private.onboarding_pool_labels%rowtype;
 permit private.onboarding_pool_permits%rowtype; item jsonb; candidate jsonb; verdict jsonb;
 labels jsonb:='[]'; owned jsonb:='[]'; busy jsonb:='[]'; admitted boolean; token uuid;
 id uuid; cost numeric; v_requests integer; current_rules text;
begin
 if p_action='budget_configure' then
  id:=(p_data->>'budgetId')::uuid; cost:=(p_data->>'maxUsd')::numeric; v_requests:=(p_data->>'maxRequests')::integer;
  if id is null or cost is null or cost<=0 or v_requests is null or v_requests<=0 then raise exception 'onboarding_invalid_budget'; end if;
  insert into private.onboarding_pool_budgets(budget_id,max_usd,max_requests) values(id,cost,v_requests) on conflict do nothing;
  select * into b from private.onboarding_pool_budgets where budget_id=id for update;
  if b.max_usd<>cost or b.max_requests<>v_requests then raise exception 'onboarding_budget_identity_changed'; end if;
  select rules_version into current_rules from private.onboarding_pool_policy for update;
  if exists(select 1 from public.onboarding_pool_claims where checkpoint->>'budgetId' is not null and checkpoint->>'budgetId'<>id::text)
   then raise exception 'onboarding_budget_identity_changed'; end if;
  insert into private.onboarding_pool_policy(singleton,rules_version,budget_id) values(true,p_data->>'rulesVersion',id)
   on conflict(singleton) do update set rules_version=excluded.rules_version,budget_id=excluded.budget_id
    where onboarding_pool_policy.budget_id is null or onboarding_pool_policy.budget_id=excluded.budget_id;
  if not found then raise exception 'onboarding_budget_identity_changed'; end if;
  return jsonb_build_object('budgetId',id,'maxUsd',b.max_usd,'maxRequests',b.max_requests,
   'reservedUsd',b.reserved_usd,'reservedRequests',b.reserved_requests);
 elsif p_action='budget_read' then
  select x.* into b from private.onboarding_pool_budgets x join private.onboarding_pool_policy p on p.budget_id=x.budget_id;
  if not found then return jsonb_build_object('configured',false); end if;
  return jsonb_build_object('configured',true,'budgetId',b.budget_id,'maxUsd',b.max_usd,'maxRequests',b.max_requests,
   'reservedUsd',b.reserved_usd,'reservedRequests',b.reserved_requests);
 elsif p_action='inventory' then
  return jsonb_build_object('admitted',private.onboarding_pool_inventory(p_niche));
 elsif p_action='seed_export' then
  return jsonb_build_object('posts',(select coalesce(jsonb_agg(jsonb_build_object('niche',niche,'post_id',post_id,'card',card) order by niche,post_id),'[]')
   from public.onboarding_seed_posts where private.onboarding_label_current(card)),
   'labels',(select coalesce(jsonb_agg(jsonb_build_object('post_id',l.post_id,'text_hash',l.text_hash,'rules_version',l.rules_version,
    'status',l.status,'label',l.label,'classified_at',l.classified_at) order by l.post_id,l.text_hash),'[]')
    from private.onboarding_pool_labels l join private.onboarding_pool_policy p on p.rules_version=l.rules_version where l.status in ('admitted','rejected')),
   'rulesVersion',(select rules_version from private.onboarding_pool_policy));
 elsif p_action='budget_reserve' then
  id:=(p_data->>'budgetId')::uuid; cost:=(p_data->>'usd')::numeric; v_requests:=(p_data->>'requests')::integer;
  if id is null or p_token is null or cost is null or cost<=0 or v_requests is null or v_requests<=0 then raise exception 'onboarding_invalid_budget'; end if;
  select * into b from private.onboarding_pool_budgets where budget_id=id for update;
  if not found or b.reserved_usd+cost>b.max_usd or b.reserved_requests+v_requests>b.max_requests then return jsonb_build_object('reserved',false); end if;
  update private.onboarding_pool_budgets set reserved_usd=reserved_usd+cost,reserved_requests=reserved_requests+v_requests where budget_id=id;
  insert into private.onboarding_pool_reservations(budget_id,usd,requests,owner_token) values(id,cost,v_requests,p_token) returning * into q;
  return jsonb_build_object('reserved',true,'reservationId',q.reservation_id);
 elsif p_action='budget_finish' then
  select * into q from private.onboarding_pool_reservations where reservation_id=(p_data->>'reservationId')::uuid for update;
  if not found or q.owner_token is distinct from p_token or q.state<>'reserved' then return jsonb_build_object('live',false); end if;
  cost:=(p_data->>'usedUsdBound')::numeric; v_requests:=(p_data->>'attempts')::integer;
  if cost is null or cost<=0 or cost>q.usd or v_requests is null or v_requests<1 or v_requests>q.requests then raise exception 'onboarding_invalid_budget'; end if;
  update private.onboarding_pool_budgets set reserved_usd=reserved_usd-(q.usd-cost),reserved_requests=reserved_requests-(q.requests-v_requests) where budget_id=q.budget_id;
  update private.onboarding_pool_reservations set state='sent',usd=cost,requests=v_requests where reservation_id=q.reservation_id;
  return jsonb_build_object('live',true);
 elsif p_action in ('budget_sent','budget_unsent') then
  select * into q from private.onboarding_pool_reservations where reservation_id=(p_data->>'reservationId')::uuid for update;
  if not found or q.owner_token is distinct from p_token or q.state<>'reserved' then return jsonb_build_object('live',false); end if;
  if p_action='budget_unsent' then
   update private.onboarding_pool_budgets set reserved_usd=reserved_usd-q.usd,reserved_requests=reserved_requests-q.requests where budget_id=q.budget_id;
  end if;
  update private.onboarding_pool_reservations set state=case when p_action='budget_sent' then 'sent' else 'unsent' end where reservation_id=q.reservation_id;
  return jsonb_build_object('live',true);
 end if;
 select * into j from public.onboarding_pool_claims where niche=p_niche for update;
 if not found or j.status<>'active' or j.token is distinct from p_token or j.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
 if p_action='labels_claim' then
  select rules_version into current_rules from private.onboarding_pool_policy;
  if current_rules is distinct from p_data->>'rulesVersion' then raise exception 'onboarding_rules_changed'; end if;
  for candidate in select value from jsonb_array_elements(p_data->'posts') order by value->>'postId' loop
   insert into private.onboarding_pool_labels(post_id,text_hash,rules_version,status,owner_token,deadline_at)
    values(candidate->>'postId',private.onboarding_text_hash(candidate->>'text'),current_rules,'active',p_token,j.deadline_at) on conflict do nothing;
   select * into v_label from private.onboarding_pool_labels where post_id=candidate->>'postId'
    and text_hash=private.onboarding_text_hash(candidate->>'text') and rules_version=current_rules for update;
   update public.onboarding_seed_posts set card=(card-'text'-'author'-'permalink')||(candidate-'niche')
    where post_id=candidate->>'postId' and private.onboarding_text_hash(card->>'text') is distinct from private.onboarding_text_hash(candidate->>'text');
   if v_label.status in ('admitted','rejected') then
    labels:=labels||jsonb_build_array(v_label.label);
    if v_label.status='admitted' then
     insert into public.onboarding_seed_posts(niche,post_id,card) values(p_niche,v_label.post_id,candidate||jsonb_build_object('format',v_label.label->>'format'))
      on conflict(niche,post_id) do update set card=excluded.card;
    end if;
   elsif v_label.owner_token=p_token or v_label.deadline_at<=clock_timestamp() then
    update private.onboarding_pool_labels set owner_token=p_token,deadline_at=j.deadline_at where post_id=v_label.post_id and text_hash=v_label.text_hash and rules_version=v_label.rules_version;
    owned:=owned||jsonb_build_array(candidate);
   else busy:=busy||jsonb_build_array(candidate); end if;
  end loop;
  return jsonb_build_object('live',true,'labels',labels,'owned',owned,'busy',busy);
 elsif p_action='labels_finish' then
  select rules_version into current_rules from private.onboarding_pool_policy;
  if current_rules is distinct from p_data->>'rulesVersion' then return jsonb_build_object('live',false); end if;
  if jsonb_typeof(p_data->'posts') is distinct from 'array' or jsonb_typeof(p_data->'labels') is distinct from 'array' then raise exception 'onboarding_invalid_classification'; end if;
  if jsonb_array_length(p_data->'posts')<>jsonb_array_length(p_data->'labels')
   or (select count(distinct value->>'postId') from jsonb_array_elements(p_data->'posts'))<>jsonb_array_length(p_data->'posts')
   or (select count(distinct value->>'postId') from jsonb_array_elements(p_data->'labels'))<>jsonb_array_length(p_data->'posts') then raise exception 'onboarding_invalid_classification'; end if;
  for candidate in select value from jsonb_array_elements(p_data->'posts') order by value->>'postId' loop
   select * into v_label from private.onboarding_pool_labels where post_id=candidate->>'postId'
    and text_hash=private.onboarding_text_hash(candidate->>'text') and rules_version=current_rules for update;
   if not found or v_label.status<>'active' or v_label.owner_token is distinct from p_token or v_label.deadline_at<=clock_timestamp() then return jsonb_build_object('live',false); end if;
   select value into verdict from jsonb_array_elements(p_data->'labels') where value->>'postId'=v_label.post_id;
   if verdict is null or jsonb_typeof(verdict->'quality') is distinct from 'number'
    or (verdict->>'quality')::numeric not between 1 and 5 or (verdict->>'quality')::numeric<>trunc((verdict->>'quality')::numeric)
    or not coalesce(verdict->>'format' in ('curated_resource_list','before_after','numbered_list','question_hook','motivational_imperative','framework','contrarian_take','quote_attribution','story_arc','observation'),false)
    or jsonb_typeof(verdict->'safe') is distinct from 'boolean' or jsonb_typeof(verdict->'isPitch') is distinct from 'boolean'
    or jsonb_typeof(verdict->'isSpam') is distinct from 'boolean' or jsonb_typeof(verdict->'isThreadFragment') is distinct from 'boolean'
    or not array(select jsonb_object_keys(verdict)) <@ array['postId','quality','safe','isPitch','isSpam','isThreadFragment','format'] then raise exception 'onboarding_invalid_classification'; end if;
  end loop;
  for candidate in select value from jsonb_array_elements(p_data->'posts') order by value->>'postId' loop
   select value into verdict from jsonb_array_elements(p_data->'labels') where value->>'postId'=candidate->>'postId';
   admitted:=(verdict->>'quality')::integer>=4 and (verdict->>'safe')::boolean and not (verdict->>'isPitch')::boolean and not (verdict->>'isSpam')::boolean and not (verdict->>'isThreadFragment')::boolean;
   update private.onboarding_pool_labels set status=case when admitted then 'admitted' else 'rejected' end,label=verdict,
    owner_token=null,deadline_at=null,classified_at=clock_timestamp() where post_id=candidate->>'postId' and text_hash=private.onboarding_text_hash(candidate->>'text') and rules_version=current_rules;
   if admitted then
    insert into public.onboarding_seed_posts(niche,post_id,card) values(p_niche,candidate->>'postId',candidate||jsonb_build_object('format',verdict->>'format'))
     on conflict(niche,post_id) do update set card=excluded.card;
    update public.onboarding_seed_posts set card=card||jsonb_build_object('format',verdict->>'format')
     where post_id=candidate->>'postId' and private.onboarding_text_hash(card->>'text')=private.onboarding_text_hash(candidate->>'text');
   end if;
  end loop;
  return jsonb_build_object('live',true);
 elsif p_action='labels_release' then
  delete from private.onboarding_pool_labels where status='active' and owner_token=p_token;
  return jsonb_build_object('live',true);
 elsif p_action='permit_claim' then
  select * into permit from private.onboarding_pool_permits where owner_token is null or deadline_at<=clock_timestamp() order by slot for update skip locked limit 1;
  if not found then return jsonb_build_object('live',true,'claimed',false); end if;
  token:=gen_random_uuid();
  update private.onboarding_pool_permits set owner_token=token,deadline_at=j.deadline_at where slot=permit.slot;
  return jsonb_build_object('live',true,'claimed',true,'permitToken',token,'slot',permit.slot);
 elsif p_action='permit_release' then
  update private.onboarding_pool_permits set owner_token=null,deadline_at=null where slot=(p_data->>'slot')::integer and owner_token=(p_data->>'permitToken')::uuid;
  return jsonb_build_object('live',found);
 end if;
 raise exception 'onboarding_invalid_action';
end $$;
revoke all on function private.onboarding_pool_control(text,text,uuid,jsonb) from public,anon,authenticated,service_role;

create or replace function private.onboarding_pool_view(p_niches text[],p_scoped boolean)
returns jsonb language plpgsql set search_path='' as $$
declare
 topics text[] := array['artificial-intelligence','build-in-public','startups','technology','design','software-development','marketing','business-finance','personal-finance','cryptocurrency','science','health-fitness','career','memes'];
 formats text[] := array['curated_resource_list','before_after','numbered_list','question_hook','motivational_imperative','framework','contrarian_take','quote_attribution','story_arc','observation'];
 candidates jsonb; cards jsonb; deck jsonb := '[]'; c jsonb;
 used_ids text[] := '{}'; used_topics text[] := '{}'; used_formats text[] := '{}'; used_authors text[] := '{}';
 target text; claim public.onboarding_pool_claims%rowtype; state text; code text;
begin
 if not coalesce(p_niches <@ topics,false) then raise exception 'onboarding_invalid_niche'; end if;
 select coalesce(jsonb_agg(s.card order by t.ord,f.ord,s.post_id),'[]'::jsonb) into candidates
 from unnest(topics) with ordinality t(niche,ord)
 cross join unnest(formats) with ordinality f(format,ord)
 cross join lateral (
  select post_id,card from public.onboarding_seed_posts
  where niche=t.niche and card->>'format'=f.format
   and private.onboarding_pool_admitted(card)
   and card->>'postId'=post_id and length(post_id)>0 and card->>'niche'=t.niche
   and jsonb_typeof(card->'text')='string' and length(card->>'text') between 60 and 450
   and length(card->'author'->>'id')>0 and length(card->'author'->>'name')>0
   and length(card->'author'->>'handle')>0 and length(card->>'permalink')>0
  order by post_id limit 6
 ) s where cardinality(p_niches)=0 or t.niche=any(p_niches);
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
  deck:=deck||jsonb_build_array(c);
  used_ids:=array_append(used_ids,c->>'postId');
  used_topics:=array_append(used_topics,c->>'niche');
  used_formats:=array_append(used_formats,c->>'format');
  used_authors:=array_append(used_authors,c->'author'->>'id');
 end loop;
 if jsonb_array_length(deck)=6 then
  return jsonb_build_object('cards',cards,'deck',deck,'target',null,'status','ready','code',null);
 end if;
 if p_scoped and cardinality(p_niches)>0 then
  select t.niche into target from unnest(topics) with ordinality t(niche,ord)
  left join public.onboarding_pool_claims j on j.niche=t.niche
  cross join lateral (
   select count(distinct value->>'postId') as posts from jsonb_array_elements(candidates) where value->>'niche'=t.niche
  ) stock where t.niche=any(p_niches)
  order by case when j.status='active' and j.deadline_at>clock_timestamp() then 0
   when j.status is null or j.status in ('pending','ready') then 1 else 2 end,stock.posts,t.ord limit 1;
  select * into claim from public.onboarding_pool_claims where niche=target;
 else
  select t.niche into target from unnest(topics) with ordinality t(niche,ord)
  cross join lateral (
   select count(distinct value->>'postId') as posts,count(distinct value->>'format') as styles,
    count(distinct value->'author'->>'id') as authors
   from jsonb_array_elements(candidates) where value->>'niche'=t.niche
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
  if not scoped then return private.onboarding_pool_view(case when p_niche is null then '{}'::text[] else array[p_niche] end,false); end if;
  select s.* into run from public.workspaces ws join public.projects p on p.workspace_id=ws.id
   join public.social_accounts a on a.workspace_id=ws.id and a.platform='x' and a.disconnected_at is null
   left join public.onboarding_signals s on s.workspace_id=ws.id and s.x_user_id=p_data->>'p_x' and s.project_id=p.id
   where ws.id=(p_data->>'p_workspace')::uuid and ws.owner_id=(p_data->>'p_user')::uuid
    and p.id=(p_data->>'p_project')::uuid and a.meta->>'xUserId'=p_data->>'p_x' and length(p_data->>'p_x')>0;
  if not found then raise exception 'onboarding_not_connected'; end if;
  if run.workspace_id is null then return jsonb_build_object('cards','[]'::jsonb,'deck','[]'::jsonb,'target',null,'status','pending','code',null,'selectionReady',false,'niche',null); end if;
  return private.onboarding_deck_view(run);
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
   view:=private.onboarding_deck_view(run);
   if jsonb_array_length(run.deck)>0 or run.completed_at is not null or view->>'status'='ready' then return jsonb_build_object('claimed',false,'status','ready'); end if;
   if view->>'target' is distinct from p_niche or view->>'code'='storage_unavailable' then return jsonb_build_object('claimed',false,'status',view->>'status'); end if;
  end if;
  if r.status='active' and r.deadline_at>clock_timestamp() then return jsonb_build_object('claimed',false,'status','active'); end if;
  if scoped and (r.status in ('empty','unavailable') or (r.status='active' and (r.deadline_at is null or r.deadline_at<=clock_timestamp())))
   and not coalesce((p_data->>'retry')::boolean,false) then return jsonb_build_object('claimed',false,'status',view->>'status'); end if;
  if not scoped and p_data->>'mode'='demand' and private.onboarding_pool_view(array[p_niche],false)->>'status'='ready' then return jsonb_build_object('claimed',false,'status','ready'); end if;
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
  for w in select workspace_id,x_user_id from public.onboarding_signals where jsonb_array_length(deck)=0 and completed_at is null order by workspace_id,x_user_id for update loop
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
   if jsonb_array_length(run.deck)<>0 or run.completed_at is not null then continue; end if;
   view:=private.onboarding_deck_view(run);
   if not (view->>'selectionReady')::boolean then continue; end if;
   if jsonb_array_length(view->'niches')>0 and not (view->'niches' ? p_niche) then continue; end if;
   update public.onboarding_signals set deck=case when view->>'status'='ready' then view->'deck' else deck end,deck_niche=view->>'niche',
    deck_status=case when (view->>'preservePreparation')::boolean then deck_status else view->>'status' end,
    deck_code=case when (view->>'preservePreparation')::boolean and deck_status='active' then deck_code else view->>'code' end
    where workspace_id=(item->>'workspace')::uuid and x_user_id=item->>'x' and jsonb_array_length(deck)=0 and completed_at is null;
   if found and view->>'status'='ready' then
    issue_logs:=issue_logs||jsonb_build_array(private.onboarding_deck_issue(view->'deck',issue_started));
   end if;
   for c in select value->'author' from jsonb_array_elements(view->'cards') loop
    if c->>'id'=item->>'x' then continue; end if;
    insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile,sources)
     values((item->>'workspace')::uuid,item->>'x',c->>'id',c,array['pool']) on conflict(workspace_id,x_user_id,creator_id) do update
     set sources=array(select distinct s from unnest(onboarding_creator_candidates.sources||array['pool']) s order by s);
   end loop;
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
   evidence_code=case when b='dna' then null else evidence_code end,
   deck_status=case when b='dna' and jsonb_array_length(deck)=0 and completed_at is null
    and not (deck_status='unavailable' and deck_code='storage_unavailable') then 'active' else deck_status end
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
   where workspace_id=p_workspace and x_user_id=p_x returning * into r;
  if jsonb_array_length(r.deck)=0 and r.completed_at is null then
   view:=private.onboarding_deck_view(r);
   update public.onboarding_signals set deck=case when view->>'status'='ready' then view->'deck' else deck end,
     deck_niche=view->>'niche',
     deck_status=case when (view->>'preservePreparation')::boolean then deck_status else view->>'status' end,
     deck_code=case when (view->>'preservePreparation')::boolean and deck_status='active' then deck_code else view->>'code' end
    where workspace_id=p_workspace and x_user_id=p_x and jsonb_array_length(deck)=0 and completed_at is null;
   if view->>'status'='ready' then
    issue_logs:=issue_logs||jsonb_build_array(private.onboarding_deck_issue(view->'deck',issue_started));
    for c in select value->'author' from jsonb_array_elements(view->'cards') loop
     if c->>'id'=p_x then continue; end if;
     insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile,sources)
      values(p_workspace,p_x,c->>'id',c,array['pool']) on conflict(workspace_id,x_user_id,creator_id) do update
      set sources=array(select distinct s from unnest(onboarding_creator_candidates.sources||array['pool']) s order by s);
    end loop;
   end if;
  end if;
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
 return jsonb_build_object('live',true,'deckIssues',issue_logs);
end $$;

create or replace function public.onboarding_mutate(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_action text,p_data jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype; cards jsonb; c jsonb; ids text[]; fact_result jsonb; view jsonb; issue_logs jsonb:='[]'; issue_started timestamptz:=clock_timestamp();
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 if p_action='init' then
  insert into public.onboarding_signals(workspace_id,x_user_id,project_id) values(p_workspace,p_x,p_project) on conflict do nothing;
 end if;
 select * into r from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x for update;
 if not found then raise exception 'onboarding_not_started'; end if;
 if r.project_id<>p_project then raise exception 'onboarding_project_changed'; end if;
 if p_action in ('init','deal') and jsonb_array_length(r.deck)=0 and r.completed_at is null then
  if p_action='init' and coalesce((p_data->>'retry')::boolean,false)
   and r.deck_status='unavailable' and r.deck_code='storage_unavailable' then
   update public.onboarding_signals set deck_status='empty',deck_code=null where workspace_id=p_workspace and x_user_id=p_x returning * into r;
  end if;
  view:=private.onboarding_deck_view(r);
  if p_action='deal' and p_data->>'deckPreparation'='settled' and (
   (p_data->>'dnaToken' is not null and p_data->>'dnaToken'=r.evidence_token::text and r.evidence_deadline_at>clock_timestamp())
   or (p_data->>'dnaToken' is null and (view->>'selectionReady')::boolean)) then
   if r.deck_status='active' then
    update public.onboarding_signals set deck_status='empty' where workspace_id=p_workspace and x_user_id=p_x returning * into r;
   end if;
   view:=private.onboarding_deck_view(r);
  end if;
  if p_action='deal' and p_data->>'code'='storage_unavailable' and view->>'status'<>'ready' then
   view:=view||jsonb_build_object('status','unavailable','code','storage_unavailable','preservePreparation',false);
  end if;
  update public.onboarding_signals set deck=case when view->>'status'='ready' then view->'deck' else deck end,
     deck_niche=view->>'niche',
     deck_status=case when (view->>'preservePreparation')::boolean then deck_status else view->>'status' end,
     deck_code=case when (view->>'preservePreparation')::boolean and deck_status='active' then deck_code else view->>'code' end
   where workspace_id=p_workspace and x_user_id=p_x and jsonb_array_length(deck)=0 and completed_at is null;
  if view->>'status'='ready' then
   issue_logs:=issue_logs||jsonb_build_array(private.onboarding_deck_issue(view->'deck',issue_started));
    for c in select value->'author' from jsonb_array_elements(view->'cards') loop
     if c->>'id'=p_x then continue; end if;
     insert into public.onboarding_creator_candidates(workspace_id,x_user_id,creator_id,profile,sources)
      values(p_workspace,p_x,c->>'id',c,array['pool']) on conflict(workspace_id,x_user_id,creator_id) do update
      set sources=array(select distinct s from unnest(onboarding_creator_candidates.sources||array['pool']) s order by s);
    end loop;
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
 return coalesce(fact_result,jsonb_build_object('ok',true))||jsonb_build_object('deckIssues',issue_logs);
end $$;

