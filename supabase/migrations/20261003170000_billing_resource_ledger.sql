begin;

alter table public.ai_budget_policies drop constraint ai_budget_policies_tier_check;
alter table public.ai_budget_policies drop constraint ai_budget_policies_check;
alter table public.ai_budget_policies add constraint ai_budget_policies_tier_check check(tier in ('guest','free','pro','advanced'));
alter table public.ai_budget_policies add constraint ai_budget_policies_check check(
  (tier='guest' and interval_kind='lifetime') or (tier='free' and interval_kind in ('lifetime','growth_week'))
  or (tier in ('pro','advanced') and interval_kind='subscription_month'));
alter table public.ai_budget_periods drop constraint ai_budget_periods_tier_check;
alter table public.ai_budget_periods drop constraint ai_budget_periods_check1;
alter table public.ai_budget_periods add constraint ai_budget_periods_tier_check check(tier in ('guest','free','pro','advanced'));
alter table public.ai_budget_periods add constraint ai_budget_periods_check1 check(
  (tier in ('guest','free') and anchor_day is null and anchor_time is null)
  or (tier in ('pro','advanced') and ends_at is not null and anchor_day is not null and anchor_time is not null));
drop index public.ai_budget_free_lifetime_unique;
alter table public.ai_budget_periods
  add column resource text not null default 'ai' check(resource in ('ai','publishing','api_reply')),
  add column source_kind text not null default 'historical' check(source_kind in ('historical','permanent_starter','billing_v2_free_launch','mission','paid_base','paid_delta')),
  add column evidence_ref text,
  add column base_grant_id uuid references public.ai_budget_periods(id),
  add column subscription_id text,
  add column order_id text,
  add column retired_at timestamptz,
  add column revoked_at timestamptz,
  add column refund_hold_id text;
create unique index ai_resource_starter_once on public.ai_budget_periods(account_id,resource,source_kind)
  where source_kind in ('permanent_starter','billing_v2_free_launch');
create unique index ai_resource_paid_base_once on public.ai_budget_periods(account_id,subscription_id,starts_at,resource)
  where source_kind='paid_base';
create index ai_resource_sources on public.ai_budget_periods(account_id,resource,id);
alter table public.ai_entitlement_events drop constraint ai_entitlement_events_tier_check;
alter table public.ai_entitlement_events add constraint ai_entitlement_events_tier_check check(tier in ('guest','free','pro','advanced'));

alter table public.ai_credit_requests alter column period_id drop not null;
alter table public.ai_credit_requests drop constraint ai_credit_requests_reserved_units_check;
alter table public.ai_credit_requests drop constraint ai_credit_requests_status_check;
alter table public.ai_credit_requests drop constraint ai_credit_requests_check1;
alter table public.ai_credit_requests
  add column funding_kind text not null default 'user_metered' check(funding_kind in ('user_metered','legacy_unmetered','postmine_sponsored')),
  add column resource text not null default 'ai' check(resource in ('ai','publishing','api_reply')),
  add column quote jsonb,
  add column storage_fingerprint text,
  add column model_fingerprint text,
  add column sponsor_binding jsonb,
  add column legacy_proof_ref text,
  add column result_ref text,
  add column dispatch_evidence_ref text,
  add column released_units bigint not null default 0 check(released_units>=0),
  add column router_start_id uuid,
  add column router_started_at timestamptz,
  add column dispatch_closed boolean not null default false,
  add column never_started_evidence_ref text,
  add constraint ai_credit_requests_status_check check(status in ('reserved','unknown','finalized','released','revoked','incident')),
  add constraint ai_credit_requests_terminal check((status in ('reserved','unknown') and finalized_at is null)
    or (status in ('finalized','released','revoked','incident') and finalized_at is not null)),
  add constraint ai_credit_requests_funding check(
    (funding_kind='user_metered' and reserved_units>0 and period_id is not null and sponsor_binding is null)
    or (funding_kind='legacy_unmetered' and resource<>'ai' and reserved_units=0 and charged_units=0 and period_id is null and legacy_proof_ref is not null and sponsor_binding is null)
    or (funding_kind='postmine_sponsored' and resource='ai' and reserved_units=0 and charged_units=0 and released_units=0 and period_id is null and sponsor_binding is not null
      and storage_fingerprint ~ '^[a-f0-9]{64}$' and model_fingerprint ~ '^[a-f0-9]{64}$')),
  add constraint ai_credit_requests_start check((router_start_id is null)=(router_started_at is null));
alter table public.ai_credit_requests drop constraint ai_reply_result;
alter table public.ai_credit_requests add constraint ai_reply_result
 check(reply_text is null or (resource='ai' and char_length(btrim(reply_text))>0));
alter table public.ai_provider_attempts add column model_fingerprint text;
alter table public.ai_provider_calls add column model_fingerprint text;

create table public.ai_resource_allocations (
  request_record_id uuid not null references public.ai_credit_requests(id) on delete cascade,
  grant_id uuid not null references public.ai_budget_periods(id) on delete cascade,
  units bigint not null check(units>0),
  primary key(request_record_id,grant_id)
);
create table public.ai_accounting_evidence (
  ref text primary key check(btrim(ref)<>''),
  account_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check(kind in ('permanent_create','permanent_convert','mission','paid_order','legacy_paid','legacy_exit','result','no_send','refund','operator_authorization','product_mapping','native_dispatch','historical_hold')),
  facts jsonb not null check(jsonb_typeof(facts)='object'),
  achieved_at timestamptz not null default clock_timestamp(),
  observed_at timestamptz not null default clock_timestamp()
);
create index ai_accounting_evidence_owner on public.ai_accounting_evidence(account_id,kind,ref);
create function private.billing_owned_immutable() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_op='DELETE' and not exists(select 1 from auth.users where id=old.account_id) then return old; end if;
 raise exception 'ai_credit_immutable_record';
end $$;
create trigger ai_accounting_evidence_immutable before update or delete on public.ai_accounting_evidence
  for each row execute function private.billing_owned_immutable();
create function private.billing_stamp_evidence() returns trigger language plpgsql set search_path='' as $$
begin new.achieved_at:=clock_timestamp(); new.observed_at:=new.achieved_at; return new; end $$;
create trigger ai_accounting_evidence_stamp before insert on public.ai_accounting_evidence
  for each row execute function private.billing_stamp_evidence();
insert into public.ai_accounting_evidence(ref,account_id,kind,facts)
select 'historical-hold:'||request.id,request.account_id,'historical_hold',
 jsonb_build_object('requestRecordId',request.id,'requestId',request.request_id,'periodId',request.period_id,
  'policyId',request.policy_id,'action',request.action,'reservedUnits',request.reserved_units::text,
  'createdAt',to_char(request.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),'reserveLedgerIds',(
    select jsonb_agg(entry.id order by entry.id) from public.ai_budget_ledger entry
    where entry.request_record_id=request.id and entry.entry_type='reserve'))
from public.ai_credit_requests request join public.ai_budget_periods source on source.id=request.period_id
where request.quote is null and request.funding_kind='user_metered'
 and request.status in ('reserved','unknown','incident') and request.reserved_units>0
 and source.account_id=request.account_id and source.reserved_units>=request.reserved_units
 and (select coalesce(sum(entry.amount_units),0) from public.ai_budget_ledger entry
   where entry.request_record_id=request.id and entry.period_id=request.period_id
    and entry.account_id=request.account_id and entry.entry_type='reserve')=request.reserved_units;
create table public.ai_billing_releases (
  ref text primary key, state text not null check(state in ('approved','executing','completed')),
  cutoff_at timestamptz not null, mission_launch_at timestamptz not null,
  mission_epoch text not null check(mission_epoch='billing_v2_launch'),
  notice_approval_ref text not null check(btrim(notice_approval_ref)<>''),
  notice_evidence_ref text not null check(btrim(notice_evidence_ref)<>''),
  founder_go_ref text not null check(btrim(founder_go_ref)<>'')
);
create table public.ai_billing_release_members (
  account_id uuid primary key references auth.users(id) on delete cascade,
  release_ref text not null references public.ai_billing_releases(ref),
  classification text not null check(classification in ('immediate_free','deferred_legacy_paid')),
  legacy_proof_ref text references public.ai_accounting_evidence(ref),
  check((classification='deferred_legacy_paid')=(legacy_proof_ref is not null))
);
create trigger ai_billing_release_members_immutable before update or delete on public.ai_billing_release_members
  for each row execute function private.billing_owned_immutable();
create function private.billing_release_immutable() returns trigger
language plpgsql set search_path='' as $$
begin
 if tg_op='DELETE' or (to_jsonb(new)-'state') is distinct from (to_jsonb(old)-'state')
  or (old.state='approved' and new.state not in ('approved','executing'))
  or (old.state='executing' and new.state not in ('executing','completed'))
  or (old.state='completed' and new.state<>'completed') then raise exception 'release_not_approved'; end if;
 if new.state='completed' and old.state<>'completed'
  and (private.billing_release_coverage(new.ref)->>'activationAllowed') is distinct from 'true'
  then raise exception 'coverage_gap'; end if;
 return new;
end $$;
create trigger ai_billing_releases_immutable before update or delete on public.ai_billing_releases
 for each row execute function private.billing_release_immutable();
create table public.ai_mission_namespaces (
  account_id uuid primary key references auth.users(id) on delete cascade,
  epoch text not null check(epoch='billing_v2_launch'),
  opened_at timestamptz not null, launch_at timestamptz not null, authority_ref text not null
);
create trigger ai_mission_namespaces_immutable before update or delete on public.ai_mission_namespaces
  for each row execute function private.billing_owned_immutable();
create table public.ai_mission_achievements (
  account_id uuid not null references auth.users(id) on delete cascade,
  mission_id text not null check(mission_id in ('confirm_about_me','prepare_first_reply','create_post','publish_post','schedule_post')),
  epoch text not null check(epoch='billing_v2_launch'),
  evidence_ref text not null references public.ai_accounting_evidence(ref),
  grant_id uuid not null references public.ai_budget_periods(id),
  primary key(account_id,mission_id,epoch)
);
create trigger ai_mission_achievements_immutable before update or delete on public.ai_mission_achievements
  for each row execute function private.billing_owned_immutable();
create table public.ai_dispatch_bindings (
  account_id uuid not null references auth.users(id) on delete cascade,
  request_id text not null, parts jsonb not null, primary key(account_id,request_id)
);
create trigger ai_dispatch_bindings_immutable before update or delete on public.ai_dispatch_bindings
  for each row execute function private.billing_owned_immutable();
create table public.ai_paid_refund_holds (
  account_id uuid not null references auth.users(id) on delete cascade,
  hold_id text not null, first_order_id text not null, authorization_ref text not null,
  grant_ids uuid[] not null, order_ids text[] not null, period jsonb not null,
  deadline_inclusive timestamptz not null, state text not null check(state in ('held','unknown','released','revoked')),
  resolution_ref text, provider_refund_id text, primary key(account_id,hold_id)
);
create table public.ai_paid_revocations (
  account_id uuid not null references auth.users(id) on delete cascade, order_id text not null,
  evidence_ref text not null references public.ai_accounting_evidence(ref),
  primary key(account_id,order_id)
);
create trigger ai_paid_revocations_immutable before update or delete on public.ai_paid_revocations
  for each row execute function private.billing_owned_immutable();

insert into public.ai_budget_policies(version,tier,grant_units,interval_kind,effective_at)
values ('billing-v2-free','free',50000000,'lifetime','1970-01-01'),
 ('billing-v2-pro','pro',900000000,'subscription_month','1970-01-01'),
 ('billing-v2-advanced','advanced',2000000000,'subscription_month','1970-01-01');
insert into public.ai_budget_rates(policy_id,provider,model,usage_kind,rate_nano_usd_per_million)
select target.id,rate.provider,rate.model,rate.usage_kind,rate.rate_nano_usd_per_million
from public.ai_budget_policies target cross join lateral (
 select distinct on (r.provider,r.model,r.usage_kind) r.* from public.ai_budget_rates r
 join public.ai_budget_policies source on source.id=r.policy_id
 order by r.provider,r.model,r.usage_kind,source.effective_at desc,source.created_at desc
) rate where target.version in ('billing-v2-free','billing-v2-pro','billing-v2-advanced');
insert into public.ai_budget_action_envelopes(policy_id,action,stage,mandatory,max_units)
select target.id,e.action,e.stage,e.mandatory,e.max_units from public.ai_budget_policies target
cross join lateral (
 select distinct on (a.action,a.stage) a.* from public.ai_budget_action_envelopes a
 join public.ai_budget_policies source on source.id=a.policy_id
 order by a.action,a.stage,source.effective_at desc,source.created_at desc
) e where target.version in ('billing-v2-free','billing-v2-pro','billing-v2-advanced');

create function private.billing_lock_owner(p_owner uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner::text,0));
  perform 1 from public.billing_account where owner_id=p_owner for update;
  if not found then raise exception 'account_not_found'; end if;
  perform 1 from public.ai_budget_periods where account_id=p_owner order by id for update;
end $$;
create function private.billing_permanent(p_owner uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform 1 from auth.users where id=p_owner and is_anonymous=false for share;
  if not found then raise exception 'permanent_account_required'; end if;
end $$;
create function private.billing_evidence(p_owner uuid,p_ref text,p_kind text) returns public.ai_accounting_evidence
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence;
begin
  select * into e from public.ai_accounting_evidence where ref=p_ref and account_id=p_owner and kind=p_kind for key share;
  if not found then raise exception 'evidence_unavailable'; end if;
  return e;
end $$;
create function private.billing_revision(p_owner uuid) returns text
language sql stable security definer set search_path='' as $$
 select encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(id,grant_units::text,bonus_units::text,reserved_units::text,spent_units::text,expired_units::text,status,retired_at,revoked_at,refund_hold_id) order by id)::text,'[]'),'UTF8')),'hex')
 from public.ai_budget_periods where account_id=p_owner;
$$;
create function private.billing_source_current(p_source public.ai_budget_periods,p_clock timestamptz) returns boolean
language sql immutable set search_path='' as $$
 select p_source.status='active' and p_source.retired_at is null and p_source.revoked_at is null
 and p_source.starts_at<=p_clock and (p_source.ends_at is null or p_source.ends_at>p_clock);
$$;
create function private.billing_live(p_source public.ai_budget_periods,p_clock timestamptz) returns boolean
language sql immutable set search_path='' as $$
 select private.billing_source_current(p_source,p_clock) and p_source.refund_hold_id is null;
$$;
create function private.billing_grant(p_owner uuid,p_resource text,p_kind text,p_key text,p_units bigint,p_tier text,
 p_evidence text,p_start timestamptz,p_end timestamptz default null,p_subscription text default null,p_order text default null,p_base uuid default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare g public.ai_budget_periods; policy uuid;
begin
 select * into g from public.ai_budget_periods where account_id=p_owner and period_key=p_key;
 if found then return g.id; end if;
 select id into policy from public.ai_budget_policies where version='billing-v2-'||p_tier;
 if policy is null then raise exception 'policy_unresolved'; end if;
 insert into public.ai_budget_periods(account_id,tier,policy_id,period_key,starts_at,ends_at,anchor_day,anchor_time,grant_units,
 resource,source_kind,evidence_ref,subscription_id,order_id,base_grant_id)
 values(p_owner,p_tier,policy,p_key,p_start,p_end,case when p_tier<>'free' then extract(day from p_start at time zone 'UTC')::smallint end,
 case when p_tier<>'free' then (p_start at time zone 'UTC')::time end,p_units,p_resource,p_kind,p_evidence,p_subscription,p_order,p_base) returning * into g;
 if p_units>0 then
  insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
  values(p_owner,g.id,policy,'grant_included',p_units,'source:'||g.id||':grant',p_kind);
 end if;
 insert into public.ai_entitlement_events(account_id,event_key,tier,period_id) values(p_owner,p_key,p_tier,g.id);
 return g.id;
end $$;
create function private.billing_grant_result(p_owner uuid,p_ids uuid[],p_disposition text) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('disposition',p_disposition,'grantIds',to_jsonb(p_ids),'snapshotRevision',private.billing_revision(p_owner));
$$;

create function public.billing_grant_starter(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; ids uuid[]:='{}'; resource text; n timestamptz; replay boolean; launch timestamptz;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 if p_input->>'authority' not in ('permanent_create','permanent_convert') then raise exception 'evidence_mismatch'; end if;
 e:=private.billing_evidence(p_owner,p_input->>'lifecycleRef',p_input->>'authority');
 n:=clock_timestamp();
 select exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='permanent_starter') into replay;
 foreach resource in array array['ai','publishing','api_reply'] loop
  ids:=array_append(ids,private.billing_grant(p_owner,resource,'permanent_starter','permanent_starter:'||resource,
   case resource when 'ai' then 50000000 else 60000000 end,'free',e.ref,e.achieved_at));
 end loop;
  select mission_launch_at into launch from public.ai_billing_releases
   where mission_epoch='billing_v2_launch' and state in ('approved','executing','completed') order by cutoff_at limit 1 for key share;
  if launch is not null then
   insert into public.ai_mission_namespaces(account_id,epoch,opened_at,launch_at,authority_ref)
   values(p_owner,'billing_v2_launch',n,launch,e.ref) on conflict do nothing;
  end if;
 return private.billing_grant_result(p_owner,ids,case when replay then 'replay' else 'applied' end);
end $$;

create function private.billing_match_legacy_renewal(p_paid public.ai_accounting_evidence,
 p_legacy public.ai_accounting_evidence,p_mapping public.ai_accounting_evidence) returns void
language plpgsql security definer set search_path='' as $$
begin
 if p_paid.account_id is distinct from p_legacy.account_id or p_mapping.account_id is distinct from p_legacy.account_id
  or p_paid.facts->>'billingReason' is distinct from 'subscription_cycle'
  or p_paid.facts->>'ownerId' is distinct from p_legacy.facts->>'ownerId'
  or p_paid.facts->>'customerId' is distinct from p_legacy.facts->>'customerId'
  or p_paid.facts->'period'->>'subscriptionId' is distinct from p_legacy.facts->>'subscriptionId'
  or p_legacy.facts->'originalPeriod'->>'endsAt' is null
  or (p_paid.facts->'period'->>'startsAt')::timestamptz<(p_legacy.facts->'originalPeriod'->>'endsAt')::timestamptz
  or p_mapping.facts->>'existingProductId' is distinct from p_legacy.facts->>'productId'
  or p_mapping.facts->>'productId' is distinct from p_paid.facts->>'productId'
  or p_mapping.facts->>'currency' is distinct from p_paid.facts->>'currency'
  or p_mapping.facts->'netAmountCents' is distinct from p_paid.facts->'netAmountCents'
  or p_mapping.facts->'expectedNetAmountCents' is distinct from p_paid.facts->'netAmountCents'
  or p_mapping.facts->>'transitionTarget' is distinct from 'pro'
  or p_mapping.facts->>'tier' is distinct from 'pro'
  then raise exception 'legacy_consideration_mismatch'; end if;
end $$;

create function private.billing_free_launch_init(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare rel public.ai_billing_releases; member public.ai_billing_release_members; proof public.ai_accounting_evidence;
 exit_proof public.ai_accounting_evidence; paid_proof public.ai_accounting_evidence; mapping public.ai_accounting_evidence;
 g public.ai_budget_periods; ids uuid[]:='{}'; resource text; n timestamptz; available bigint;
 transition jsonb:=p_input->'transitionRef';
begin
 if p_input->>'initializerKind' is distinct from 'billing_v2_free_launch'
  or btrim(coalesce(p_input->>'cohortRef',''))='' then raise exception 'cohort_mismatch'; end if;
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 if exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='permanent_starter')
  then raise exception 'cohort_mismatch'; end if;
 select * into member from public.ai_billing_release_members where account_id=p_owner and release_ref=p_input->>'cohortRef' for key share;
 if not found then return jsonb_build_object('disposition','cohort_mismatch','grantIds','[]'::jsonb,'ownerNamespaceOpenedAt',null,'snapshotRevision',null); end if;
 select * into rel from public.ai_billing_releases where ref=member.release_ref for update;
 if rel.ref is null then raise exception 'release_not_approved'; end if;
 select array_agg(source.id order by source.resource) into ids from public.ai_budget_periods source where source.account_id=p_owner and source.source_kind='billing_v2_free_launch';
 if ids is not null then return private.billing_grant_result(p_owner,ids,'replay') || jsonb_build_object('ownerNamespaceOpenedAt',(select opened_at from public.ai_mission_namespaces where account_id=p_owner)); end if;
 if rel.state not in ('approved','executing') then raise exception 'release_not_approved'; end if;
 n:=clock_timestamp();
 if member.classification='deferred_legacy_paid' then
  proof:=private.billing_evidence(p_owner,member.legacy_proof_ref,'legacy_paid');
  if transition='"release_activation"'::jsonb then
   return jsonb_build_object('disposition','excluded_paid','grantIds','[]'::jsonb,'ownerNamespaceOpenedAt',null,'snapshotRevision',null);
  end if;
  if transition->>'kind'='mapped_renewal' then
   paid_proof:=private.billing_paid_proof(p_owner,transition->'paidOrder');
   mapping:=private.billing_evidence(p_owner,transition->>'mappingRef','product_mapping');
   perform private.billing_match_legacy_renewal(paid_proof,proof,mapping);
   select * into exit_proof from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_exit'
    and facts->>'kind'='mapped_renewal' and facts->>'originalProofRef'=transition->>'originalProofRef'
    and facts->>'mappingRef'=mapping.ref and facts->>'orderId'=paid_proof.facts->>'orderId' order by ref limit 1 for key share;
   if not found then raise exception 'legacy_exit_pending'; end if;
  elsif transition->>'kind'='confirmed_lapse' then
   exit_proof:=private.billing_evidence(p_owner,transition->>'evidenceRef','legacy_exit');
   if not (transition ?& array['originalProofRef','subscriptionId','endedAt','providerObservedAt'])
    or exists(select 1 from jsonb_each(transition-'evidenceRef') field
      where exit_proof.facts->field.key is distinct from field.value) then raise exception 'evidence_mismatch'; end if;
  else raise exception 'evidence_mismatch'; end if;
  if exit_proof.facts->>'originalProofRef' is distinct from proof.ref
   or exit_proof.facts->>'subscriptionId' is distinct from proof.facts->>'subscriptionId'
   or exit_proof.facts->>'endedAt' is null or proof.facts->'originalPeriod'->>'endsAt' is null
   or (exit_proof.facts->>'endedAt')::timestamptz<(proof.facts->'originalPeriod'->>'endsAt')::timestamptz
   or (exit_proof.facts->>'endedAt')::timestamptz>n then raise exception 'legacy_exit_pending'; end if;
  if exit_proof.facts->>'kind'='confirmed_lapse' and (
   exit_proof.facts->>'providerObservedAt' is null
   or (exit_proof.facts->>'providerObservedAt')::timestamptz<(exit_proof.facts->>'endedAt')::timestamptz
   or (exit_proof.facts->>'providerObservedAt')::timestamptz>n)
   then raise exception 'legacy_exit_pending'; end if;
  if exit_proof.facts->>'kind' not in ('mapped_renewal','confirmed_lapse') then raise exception 'evidence_mismatch'; end if;
 elsif transition is distinct from '"release_activation"'::jsonb then raise exception 'evidence_mismatch'; end if;
 if member.classification='immediate_free' and exists(select 1 from public.ai_budget_periods where account_id=p_owner
   and tier in ('pro','advanced') and private.billing_live(ai_budget_periods,n)) then raise exception 'cohort_mismatch'; end if;
 for g in select * from public.ai_budget_periods where account_id=p_owner and retired_at is null and source_kind='historical' order by id loop
  available:=private.ai_period_available(g);
  update public.ai_budget_periods set retired_at=n,expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
  if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,g.policy_id,'expire',available,'launch-retire:'||g.id,'billing_v2_free_launch'); end if;
 end loop;
 ids:='{}';
 foreach resource in array array['ai','publishing','api_reply'] loop
  ids:=array_append(ids,private.billing_grant(p_owner,resource,'billing_v2_free_launch','billing_v2_free_launch:'||resource,
   case resource when 'ai' then 50000000 else 60000000 end,'free',rel.ref,n));
 end loop;
 if exists(select 1 from public.ai_mission_namespaces where account_id=p_owner) then raise exception 'cohort_mismatch'; end if;
 insert into public.ai_mission_namespaces(account_id,epoch,opened_at,launch_at,authority_ref)
 values(p_owner,'billing_v2_launch',n,rel.mission_launch_at,rel.ref);
 return private.billing_grant_result(p_owner,ids,'applied') || jsonb_build_object('ownerNamespaceOpenedAt',n);
end $$;

create function public.billing_grant_mission(p_owner uuid,p_proof jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; ns public.ai_mission_namespaces; existing uuid; g uuid; mission text;
begin
 if not (p_proof ?& array['missionId','proofRef','proofRevision','achievedAt','missionEpoch','evidenceKind'])
  or p_proof->>'missionId' is null or p_proof->>'achievedAt' is null
  or p_proof->>'missionEpoch' is null or p_proof->>'evidenceKind' is null
  then raise exception 'evidence_mismatch'; end if;
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_evidence(p_owner,p_proof->>'proofRef','mission');
 if exists(select 1 from jsonb_each(p_proof-'proofRef'-'achievedAt') field
   where e.facts->field.key is distinct from field.value)
  or e.achieved_at is distinct from (p_proof->>'achievedAt')::timestamptz
  or btrim(coalesce(p_proof->>'proofRevision',''))='' then raise exception 'evidence_mismatch'; end if;
 mission:=p_proof->>'missionId';
 if mission not in ('confirm_about_me','prepare_first_reply','create_post','publish_post','schedule_post')
  or p_proof->>'missionEpoch'<>'billing_v2_launch'
  or (mission='confirm_about_me' and p_proof->>'evidenceKind'<>'confirmed_profile')
  or (mission='prepare_first_reply' and p_proof->>'evidenceKind' not in ('prepared_reply_ai','prepared_reply_manual'))
  or (mission='create_post' and p_proof->>'evidenceKind'<>'saved_draft')
  or (mission='publish_post' and p_proof->>'evidenceKind'<>'native_receipt')
  or (mission='schedule_post' and p_proof->>'evidenceKind'<>'schedule_plan')
  then raise exception 'evidence_mismatch'; end if;
 select * into ns from public.ai_mission_namespaces where account_id=p_owner for key share;
 if not found then raise exception 'namespace_not_open'; end if;
 if e.achieved_at<greatest(ns.opened_at,ns.launch_at) then raise exception 'evidence_mismatch'; end if;
 select grant_id into existing from public.ai_mission_achievements where account_id=p_owner and mission_id=mission and epoch=ns.epoch;
 if found then return private.billing_grant_result(p_owner,array[existing],'replay'); end if;
 g:=private.billing_grant(p_owner,'ai','mission','mission:'||ns.epoch||':'||mission,50000000,'free',e.ref,e.achieved_at);
 insert into public.ai_mission_achievements values(p_owner,mission,ns.epoch,e.ref,g);
 return private.billing_grant_result(p_owner,array[g],'applied');
end $$;

create function private.billing_paid_proof(p_owner uuid,p_proof jsonb) returns public.ai_accounting_evidence
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence;
begin
 e:=private.billing_evidence(p_owner,p_proof->>'evidenceRef','paid_order');
 if not (p_proof ?& array['orderId','eventId','ownerId','customerId','checkoutId','productId','discountId',
     'billingReason','paid','currency','subtotalAmountCents','discountAmountCents','netAmountCents',
     'taxAmountCents','totalAmountCents','createdAt','period','evidenceRef'])
  or exists(select 1 from jsonb_each(p_proof-'evidenceRef') field where e.facts->field.key is distinct from field.value)
  or p_proof->>'ownerId' is distinct from p_owner::text then raise exception 'evidence_mismatch'; end if;
 if coalesce(p_proof->>'orderId','')='' or coalesce(p_proof->>'eventId','')=''
  or coalesce(p_proof->>'customerId','')='' or coalesce(p_proof->>'productId','')=''
  or coalesce(p_proof->>'createdAt','')='' or coalesce(p_proof->'period'->>'subscriptionId','')=''
  or coalesce(p_proof->'period'->>'startsAt','')='' or coalesce(p_proof->'period'->>'endsAt','')=''
  or exists(select 1 from unnest(array['subtotalAmountCents','discountAmountCents','netAmountCents','taxAmountCents','totalAmountCents']) field
    where coalesce(p_proof->>field,'') !~ '^(0|[1-9][0-9]*)$') then raise exception 'evidence_mismatch'; end if;
 if p_proof->>'paid' is distinct from 'true' then raise exception 'order_unpaid'; end if;
 if p_proof->>'currency'<>'usd' then raise exception 'product_unmapped'; end if;
 if exists(select 1 from public.ai_paid_revocations where account_id=p_owner and order_id=p_proof->>'orderId') then raise exception 'order_revoked'; end if;
 if (p_proof->'period'->>'endsAt')::timestamptz<=(p_proof->'period'->>'startsAt')::timestamptz then raise exception 'invalid_period'; end if;
 if (p_proof->>'subtotalAmountCents')::bigint-(p_proof->>'discountAmountCents')::bigint is distinct from (p_proof->>'netAmountCents')::bigint
  or (p_proof->>'netAmountCents')::bigint+(p_proof->>'taxAmountCents')::bigint is distinct from (p_proof->>'totalAmountCents')::bigint
 then raise exception 'evidence_mismatch'; end if;
 return e;
end $$;

create function public.billing_apply_paid_package(p_owner uuid,p_proof jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; mapping public.ai_accounting_evidence; member public.ai_billing_release_members;
 exit_proof public.ai_accounting_evidence; legacy public.ai_accounting_evidence; g public.ai_budget_periods;
 ids uuid[]:='{}'; resource text; target_tier text; n timestamptz;
 start_at timestamptz; end_at timestamptz; sub text; order_ref text; amount bigint; replay boolean; init jsonb;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_paid_proof(p_owner,p_proof);
 if p_proof->>'billingReason' not in ('subscription_create','subscription_cycle') then raise exception 'evidence_mismatch'; end if;
 select * into member from public.ai_billing_release_members where account_id=p_owner and classification='deferred_legacy_paid' for key share;
 if found then
  legacy:=private.billing_evidence(p_owner,member.legacy_proof_ref,'legacy_paid');
  if not exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='billing_v2_free_launch') then
   select * into exit_proof from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_exit'
    and facts->>'kind'='mapped_renewal' and facts->>'originalProofRef'=member.legacy_proof_ref
    and facts->>'orderId'=p_proof->>'orderId' order by ref limit 1 for key share;
   if not found then raise exception 'legacy_exit_pending'; end if;
  end if;
 end if;
 select * into mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
  and facts->>'productId'=p_proof->>'productId' and facts->>'currency'=p_proof->>'currency'
  and (facts->>'netAmountCents')::bigint=(p_proof->>'netAmountCents')::bigint
  and (exit_proof.ref is null or ref=exit_proof.facts->>'mappingRef')
  and (legacy.ref is null or p_proof->>'billingReason'<>'subscription_cycle'
   or p_proof->'period'->>'subscriptionId' is distinct from legacy.facts->>'subscriptionId'
   or (facts->>'existingProductId'=legacy.facts->>'productId' and facts->>'transitionTarget'='pro'
    and facts->>'tier'='pro' and facts->'expectedNetAmountCents'=facts->'netAmountCents'))
  order by ref limit 1 for key share;
 if not found then raise exception 'product_unmapped'; end if;
 target_tier:=mapping.facts->>'tier';
 if target_tier not in ('pro','advanced') then raise exception 'product_unmapped'; end if;
 if legacy.ref is not null and (exit_proof.ref is not null or
  (p_proof->>'billingReason'='subscription_cycle' and p_proof->'period'->>'subscriptionId'=legacy.facts->>'subscriptionId')) then
  perform private.billing_match_legacy_renewal(e,legacy,mapping);
 end if;
 start_at:=(p_proof->'period'->>'startsAt')::timestamptz; end_at:=(p_proof->'period'->>'endsAt')::timestamptz;
 sub:=p_proof->'period'->>'subscriptionId'; order_ref:=p_proof->>'orderId'; n:=clock_timestamp();
 if start_at>n then raise exception 'invalid_period'; end if;
 if exists(select 1 from public.ai_budget_periods where account_id=p_owner and subscription_id=sub
  and refund_hold_id is not null) then raise exception 'refund_hold'; end if;
 if exit_proof.ref is not null then
  init:=private.billing_free_launch_init(p_owner,jsonb_build_object('initializerKind','billing_v2_free_launch',
   'cohortRef',member.release_ref,'transitionRef',jsonb_build_object('kind','mapped_renewal',
    'originalProofRef',member.legacy_proof_ref,'mappingRef',mapping.ref,'paidOrder',p_proof)));
  if init->>'disposition' not in ('applied','replay') then raise exception 'cohort_mismatch'; end if;
 end if;
 select exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='paid_base'
  and subscription_id=sub and starts_at=start_at) into replay;
 if replay and exists(select 1 from public.ai_budget_periods existing where existing.account_id=p_owner and existing.source_kind='paid_base'
  and existing.subscription_id=sub and existing.starts_at=start_at and (existing.order_id<>order_ref or existing.ends_at<>end_at or existing.tier<>target_tier))
 then raise exception 'idempotency_conflict'; end if;
 if not replay then
  for g in select * from public.ai_budget_periods where account_id=p_owner and source_kind in ('paid_base','paid_delta')
   and retired_at is null and starts_at<start_at order by id loop
   amount:=private.ai_period_available(g);
   update public.ai_budget_periods set retired_at=n,expired_units=private.ai_checked_add(expired_units,amount) where id=g.id;
   if amount>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
    values(p_owner,g.id,g.policy_id,'expire',amount,'renew-retire:'||g.id,'monthly_replacement'); end if;
  end loop;
 end if;
 foreach resource in array array['ai','publishing','api_reply'] loop
  amount:=case when resource='ai' then case target_tier when 'pro' then 900000000 else 2000000000 end
   else case target_tier when 'pro' then 500000000 else 800000000 end end;
  ids:=array_append(ids,private.billing_grant(p_owner,resource,'paid_base','paid:'||sub||':'||start_at::text||':'||resource,
   amount,target_tier,e.ref,start_at,end_at,sub,order_ref));
 end loop;
 return private.billing_grant_result(p_owner,ids,case when replay then 'replay' else 'applied' end);
end $$;

create function public.billing_apply_upgrade_delta(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; mapping public.ai_accounting_evidence; base public.ai_budget_periods; g public.ai_budget_periods;
 selected_resource text; ids uuid[]:='{}'; amount bigint; fraction numeric; effective timestamptz; n timestamptz; replay boolean;
begin
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 e:=private.billing_paid_proof(p_owner,p_input->'proof');
 select * into mapping from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
  and facts->>'productId'=e.facts->>'productId' and facts->>'currency'=e.facts->>'currency'
  and (facts->>'netAmountCents')::bigint=(e.facts->>'netAmountCents')::bigint
  and facts->>'tier'='advanced' order by ref limit 1 for key share;
 if not found then raise exception 'product_unmapped'; end if;
 select * into base from public.ai_budget_periods where account_id=p_owner and id=(p_input->>'baseGrantId')::uuid
  and source_kind='paid_base' and tier='pro';
 if not found then raise exception 'evidence_unavailable'; end if;
 if base.revoked_at is not null or base.retired_at is not null then raise exception 'order_revoked'; end if;
 if base.refund_hold_id is not null then raise exception 'refund_hold'; end if;
 effective:=(p_input->>'effectiveAt')::timestamptz; n:=clock_timestamp();
 if effective is distinct from (e.facts->>'effectiveAt')::timestamptz
  or e.facts->>'billingReason'<>'subscription_update'
  or (e.facts->'period'->>'startsAt')::timestamptz is distinct from base.starts_at
  or (e.facts->'period'->>'endsAt')::timestamptz is distinct from base.ends_at
  or e.facts->'period'->>'subscriptionId' is distinct from base.subscription_id
  or effective>n then raise exception 'evidence_mismatch'; end if;
 if effective<base.starts_at or effective>base.ends_at then raise exception 'invalid_period'; end if;
 fraction:=greatest(0,least(1,extract(epoch from base.ends_at-effective)/extract(epoch from base.ends_at-base.starts_at)));
 select exists(select 1 from public.ai_budget_periods where account_id=p_owner and source_kind='paid_delta'
  and order_id=e.facts->>'orderId') into replay;
 foreach selected_resource in array array['ai','publishing','api_reply'] loop
  select * into g from public.ai_budget_periods source where source.account_id=p_owner and source.source_kind='paid_base'
   and source.subscription_id=base.subscription_id and source.starts_at=base.starts_at and source.resource=selected_resource;
  if not found or g.revoked_at is not null or g.retired_at is not null then raise exception 'order_revoked'; end if;
  if g.ends_at is distinct from base.ends_at or g.tier<>'pro' then raise exception 'evidence_mismatch'; end if;
  if g.refund_hold_id is not null then raise exception 'refund_hold'; end if;
  amount:=floor((case selected_resource when 'ai' then 1100 else 300 end)*fraction)::bigint*1000000;
  ids:=array_append(ids,private.billing_grant(p_owner,selected_resource,'paid_delta','upgrade:'||(e.facts->>'orderId')||':'||selected_resource,
   amount,'advanced',e.ref,base.starts_at,base.ends_at,base.subscription_id,e.facts->>'orderId',g.id));
 end loop;
 return private.billing_grant_result(p_owner,ids,case when replay then 'replay' else 'applied' end);
end $$;

create function private.billing_effective_entitlement(p_owner uuid,p_clock timestamptz) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare g public.ai_budget_periods; legacy public.ai_accounting_evidence; billing public.billing_account; ids jsonb;
begin
 select * into billing from public.billing_account where owner_id=p_owner;
 if not found then raise exception 'account_not_found'; end if;
 select * into g from public.ai_budget_periods where account_id=p_owner and source_kind in ('paid_base','paid_delta')
  and status='active' and retired_at is null and revoked_at is null and starts_at<=p_clock and ends_at>p_clock
  order by case tier when 'advanced' then 0 else 1 end,starts_at desc,id limit 1;
 if found then
  select jsonb_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
   and subscription_id=g.subscription_id and starts_at=g.starts_at and source_kind in ('paid_base','paid_delta') and revoked_at is null;
  return jsonb_build_object('tier',g.tier,'paidAccess',true,'source','user_paid_v2','startsAt',g.starts_at,'endsAt',g.ends_at,
   'grantIds',ids,'legacyProof',null,'activation','active','reconciliationId',null,'autoRenew',not billing.cancel_at_period_end,'nextTier',null);
 end if;
 select * into legacy from public.ai_accounting_evidence where account_id=p_owner and kind='legacy_paid'
  and (facts->'originalPeriod'->>'startsAt')::timestamptz<=p_clock and (facts->'originalPeriod'->>'endsAt')::timestamptz>p_clock
  and not exists(select 1 from public.ai_paid_revocations where account_id=p_owner and order_id=ai_accounting_evidence.facts->>'orderId')
  and exists(select 1 from public.ai_billing_release_members where account_id=p_owner and legacy_proof_ref=ai_accounting_evidence.ref)
  order by ref limit 1;
 if found then return jsonb_build_object('tier','pro','paidAccess',true,'source','legacy_paid_period',
  'startsAt',legacy.facts->'originalPeriod'->>'startsAt','endsAt',legacy.facts->'originalPeriod'->>'endsAt',
  'grantIds','[]'::jsonb,'legacyProof',legacy.facts||jsonb_build_object('evidenceRef',legacy.ref),
  'activation','active','reconciliationId',null,'autoRenew',not billing.cancel_at_period_end,'nextTier',null); end if;
 return jsonb_build_object('tier','free','paidAccess',false,'source','none','startsAt',null,'endsAt',null,'grantIds','[]'::jsonb,
  'legacyProof',null,'activation',case when exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
   and not exists(select 1 from public.ai_paid_revocations where account_id=p_owner and order_id=ai_accounting_evidence.facts->>'orderId'))
   then 'paid_activation_pending' else 'none' end,'reconciliationId',null,'autoRenew',false,'nextTier',null);
end $$;

create or replace function private.resolve_refresh_tier(p_user_id uuid,p_now timestamptz) returns text
language plpgsql stable security definer set search_path='' as $$
declare is_anonymous boolean;
begin
 select u.is_anonymous into is_anonymous from auth.users u where u.id=p_user_id;
 if not found then raise exception 'refresh_user_not_found'; end if;
 if is_anonymous then raise exception 'refresh_registration_required'; end if;
 if (private.billing_effective_entitlement(p_user_id,p_now)->>'paidAccess')::boolean then
  return 'pro';
 end if;
 return 'free';
end $$;

create function public.billing_read_snapshot(p_owner uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare n timestamptz; entitlement jsonb; resources jsonb:='{}'; selected_resource text; balance jsonb; hold public.ai_paid_refund_holds;
begin
 perform private.billing_lock_owner(p_owner);
 perform private.billing_close_never_started_ai_locked(p_owner);
 n:=clock_timestamp();
 entitlement:=private.billing_effective_entitlement(p_owner,n);
 foreach selected_resource in array array['ai','publishing','api_reply'] loop
  if selected_resource<>'ai' and entitlement->>'source'='legacy_paid_period' then
   balance:=jsonb_build_object('kind','legacy_unmetered','available',null,'quotaReserved',null,'originalPeriodEnd',entitlement->>'endsAt',
    'evidenceRef',entitlement->'legacyProof'->>'evidenceRef');
  else
   select jsonb_build_object('kind','metered',
    'availableUnits',coalesce(sum(case when private.billing_live(g,n) then private.ai_period_available(g) else 0 end),0)::text,
    'reservedUnits',coalesce(sum(g.reserved_units),0)::text,
    'spentUnits',coalesce(sum(case when private.billing_source_current(g,n) then g.spent_units else 0 end),0)::text,
    'allocations',coalesce(jsonb_agg(jsonb_build_object('grantId',g.id,'periodId',g.id,'resource',g.resource,
      'bucket',case when g.tier in ('pro','advanced') then 'paid_monthly' else 'free_lifetime' end,
      'units',case when private.billing_source_current(g,n) then
        (g.grant_units::numeric+g.bonus_units-g.expired_units)::text else g.reserved_units::text end) order by g.id),'[]'::jsonb)) into balance
    from public.ai_budget_periods g where g.account_id=p_owner and g.resource=selected_resource
      and (private.billing_source_current(g,n) or g.reserved_units>0);
  end if;
  resources:=resources||jsonb_build_object(selected_resource,balance);
 end loop;
 select * into hold from public.ai_paid_refund_holds where account_id=p_owner and state in ('held','unknown') order by hold_id limit 1;
 return jsonb_build_object('asOf',n,'revision',private.billing_revision(p_owner),'entitlement',entitlement,
  'monthlyRefreshAt',entitlement->>'endsAt','resources',resources,'refundHold',
  case when hold.hold_id is not null then jsonb_build_object('holdId',hold.hold_id,'state',hold.state) end);
end $$;

create function private.billing_request_result(p_request public.ai_credit_requests,p_disposition text) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('disposition',p_disposition,'requestId',p_request.request_id,'status',case when p_request.status='incident' then 'unknown' else p_request.status end,
 'allocations',coalesce((select jsonb_agg(jsonb_build_object('grantId',g.id,'periodId',g.id,'resource',g.resource,
  'bucket',case when g.tier in ('pro','advanced') then 'paid_monthly' else 'free_lifetime' end,'units',a.units::text) order by g.id)
  from public.ai_resource_allocations a join public.ai_budget_periods g on g.id=a.grant_id where a.request_record_id=p_request.id),
  (select jsonb_build_array(jsonb_build_object('grantId',source.id,'periodId',source.id,'resource',source.resource,
    'bucket',case when source.tier in ('pro','advanced') then 'paid_monthly' else 'free_lifetime' end,'units',p_request.reserved_units::text))
   from public.ai_budget_periods source where source.id=p_request.period_id and p_request.funding_kind='user_metered' and p_request.quote is null),'[]'::jsonb),
 'chargedUnits',p_request.charged_units::text,
 'releasedUnits',(case when p_request.funding_kind='user_metered' and p_request.quote is null and p_request.status in ('finalized','released')
   then p_request.reserved_units-p_request.charged_units else p_request.released_units end)::text,'resultRef',p_request.result_ref,
 'snapshotRevision',case when p_request.funding_kind='postmine_sponsored' then null else private.billing_revision(p_request.account_id) end,
 'sponsor',case when p_request.funding_kind='postmine_sponsored' then p_request.sponsor_binding||jsonb_build_object(
  'requestRecordId',p_request.id,'storageFingerprint',p_request.storage_fingerprint,'modelFingerprint',p_request.model_fingerprint,
  'requestStartId',p_request.router_start_id,'startedAt',p_request.router_started_at,'dispatchClosed',p_request.dispatch_closed,
  'neverStartedEvidenceRef',p_request.never_started_evidence_ref) end);
$$;
create function public.billing_read_request(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; result jsonb;
begin
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId';
 if not found then raise exception 'request_not_found'; end if;
 if r.funding_kind='postmine_sponsored' then
  result:=public.billing_read_sponsored_request(p_owner,r.id);
  if result is null then raise exception 'home_context_lost'; end if;
  return result;
 end if;
 return private.billing_request_result(r,case when r.status in ('reserved','unknown','incident') then 'joined' else 'replay' end);
end $$;
create function private.billing_refuse_sponsor(p_owner uuid,p_request text) returns void
language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from public.ai_credit_requests where account_id=p_owner and request_id=p_request and funding_kind='postmine_sponsored')
  then raise exception 'home_context_lost'; end if;
end $$;

create function public.billing_reserve(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; g public.ai_budget_periods; entitlement jsonb; q jsonb:=p_input->'quote'; selected_resource text;
 cost bigint; remaining bigint; amount bigint; n timestamptz; policy uuid; first_source uuid; legacy_ref text; dispatch public.ai_accounting_evidence;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner); perform private.billing_permanent(p_owner);
 perform private.billing_close_never_started_ai_locked(p_owner);
 n:=clock_timestamp();
 selected_resource:=q->>'resource'; cost:=(q->>'costUnits')::bigint;
 if selected_resource is null or cost is null or selected_resource not in ('ai','publishing','api_reply')
  or cost<=0 or cost%1000000<>0 or coalesce(q->>'payloadFingerprint','') !~ '^[a-f0-9]{64}$'
  or btrim(coalesce(q->>'actionId',''))='' then raise exception 'invalid_units'; end if;
 if selected_resource='ai' and (
  (q->'native' is not null and q->'native'<>'null'::jsonb)
  or q->>'actionId' not in ('post_generate','reply_generate','ai_text_edit')
  or (q->>'actionId'='post_generate' and cost<>3000000)
  or (q->>'actionId'='reply_generate' and cost<>2000000)
  or (q->>'actionId'='ai_text_edit' and cost not in (1000000,2000000,3000000)))
 then raise exception 'scope_reduction_required'; end if;
 if (p_input->>'leaseExpiresAt')::timestamptz<=n then raise exception 'invalid_period'; end if;
 select id into policy from public.ai_budget_policies where version=q->>'policyVersion';
 if not found then raise exception 'policy_unresolved'; end if;
 if selected_resource<>'ai' and (q->'native' is null or q->'native'='null'::jsonb
   or q->'native'->>'class' is null or q->'native'->>'class' not in ('own_publication','foreign_direct_reply')
   or btrim(coalesce(q->'native'->>'groupRef',''))='' or btrim(coalesce(q->'native'->>'routeRef',''))=''
   or btrim(coalesce(q->'native'->>'finalPayloadRef',''))=''
   or (selected_resource='publishing')<>(q->'native'->>'class'='own_publication')
   or (selected_resource='api_reply' and (cost<>1000000
    or btrim(coalesce(q->'native'->>'parentId',''))='' or btrim(coalesce(q->'native'->>'parentOwnerRef',''))=''
    or btrim(coalesce(q->'native'->>'replyOriginRef',''))=''))
   or cost not in (1000000,15000000)) then raise exception 'native_class_ambiguous'; end if;
 if selected_resource<>'ai' and btrim(coalesce(p_input->>'dispatchEvidenceRef',''))='' then raise exception 'native_class_ambiguous'; end if;
 if p_input->>'dispatchEvidenceRef' is not null then
  dispatch:=private.billing_evidence(p_owner,p_input->>'dispatchEvidenceRef','native_dispatch');
  if ((dispatch.facts->>'requestId'=p_input->>'requestId' and dispatch.facts->'quote'=q)
    or exists(select 1 from jsonb_array_elements(coalesce(dispatch.facts->'parts','[]'::jsonb)) part
      where part->>'requestId'=p_input->>'requestId' and part->'quote'=q))
    is distinct from true then raise exception 'evidence_mismatch'; end if;
 end if;
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if found then
  if r.quote is distinct from q or r.dispatch_evidence_ref is distinct from p_input->>'dispatchEvidenceRef'
   or r.funding_kind='postmine_sponsored' then raise exception 'idempotency_conflict'; end if;
  return private.billing_request_result(r,case when r.status in ('reserved','unknown') then 'joined' else 'replay' end);
 end if;
 entitlement:=private.billing_effective_entitlement(p_owner,n);
 if selected_resource<>'ai' and entitlement->>'source'='legacy_paid_period' then
  legacy_ref:=entitlement->'legacyProof'->>'evidenceRef';
  insert into public.ai_credit_requests(account_id,request_id,policy_id,action,resource,funding_kind,reserved_units,lease_expires_at,quote,legacy_proof_ref,dispatch_evidence_ref)
   values(p_owner,p_input->>'requestId',policy,q->>'actionId',selected_resource,'legacy_unmetered',0,(p_input->>'leaseExpiresAt')::timestamptz,q,legacy_ref,p_input->>'dispatchEvidenceRef') returning * into r;
  return jsonb_build_object('request',private.billing_request_result(r,'admitted'),'effectiveSource','legacy_paid_period',
   'legacyProofRef',legacy_ref,'nominalUnits',cost/1000000,'quotaDebit',0,'allocations','[]'::jsonb,'originalPeriodEnd',entitlement->>'endsAt');
 end if;
 if exists(select 1 from public.ai_budget_periods source where source.account_id=p_owner and source.resource=selected_resource
  and refund_hold_id is not null and starts_at<=n and ends_at>n) then raise exception 'refund_hold'; end if;
 if (select coalesce(sum(private.ai_period_available(source)),0) from public.ai_budget_periods source where source.account_id=p_owner
  and source.resource=selected_resource and private.billing_live(source,n))<cost then raise exception 'insufficient_balance'; end if;
 select source.id into first_source from public.ai_budget_periods source where source.account_id=p_owner and source.resource=selected_resource
  and private.billing_live(source,n) and private.ai_period_available(source)>0
  order by case when source.tier in ('pro','advanced') then 0 else 1 end,source.starts_at,source.id limit 1;
 insert into public.ai_credit_requests(account_id,request_id,period_id,policy_id,action,resource,reserved_units,lease_expires_at,quote,dispatch_evidence_ref)
  values(p_owner,p_input->>'requestId',first_source,policy,q->>'actionId',selected_resource,cost,(p_input->>'leaseExpiresAt')::timestamptz,q,p_input->>'dispatchEvidenceRef') returning * into r;
 remaining:=cost;
 for g in select source.* from public.ai_budget_periods source where source.account_id=p_owner and source.resource=selected_resource
  and private.billing_live(source,n) order by case when source.tier in ('pro','advanced') then 0 else 1 end,source.starts_at,source.id loop
  amount:=least(remaining,private.ai_period_available(g));
  if amount=0 then continue; end if;
  insert into public.ai_resource_allocations values(r.id,g.id,amount);
  update public.ai_budget_periods set reserved_units=private.ai_checked_add(reserved_units,amount) where id=g.id;
  insert into public.ai_budget_ledger(account_id,period_id,request_record_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,r.id,policy,'reserve',amount,'request:'||r.id||':reserve:'||g.id,q->>'actionId');
  remaining:=remaining-amount; exit when remaining=0;
 end loop;
 return private.billing_request_result(r,'admitted');
end $$;

create function public.billing_reserve_dispatch(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare binding public.ai_dispatch_bindings; part jsonb; result jsonb; parts jsonb:='[]'; n timestamptz; dispatch public.ai_accounting_evidence;
begin
 if jsonb_typeof(p_input->'parts') is distinct from 'array' or jsonb_array_length(p_input->'parts')=0
  or exists(select 1 from jsonb_array_elements(p_input->'parts') v group by v->>'stepId' having count(*)>1)
  or exists(select 1 from jsonb_array_elements(p_input->'parts') v group by v->>'requestId' having count(*)>1)
  or exists(select 1 from jsonb_array_elements(p_input->'parts') v where btrim(coalesce(v->>'stepId',''))='' or btrim(coalesce(v->>'requestId',''))='')
 then raise exception 'idempotency_conflict'; end if;
 for part in select value from jsonb_array_elements(p_input->'parts') loop
  perform private.billing_refuse_sponsor(p_owner,part->>'requestId');
 end loop;
 perform private.billing_lock_owner(p_owner); n:=clock_timestamp();
 dispatch:=private.billing_evidence(p_owner,p_input->>'dispatchEvidenceRef','native_dispatch');
 if dispatch.facts->>'dispatchRequestId' is distinct from p_input->>'dispatchRequestId'
  or dispatch.facts->'parts' is distinct from p_input->'parts' then raise exception 'evidence_mismatch'; end if;
 select * into binding from public.ai_dispatch_bindings where account_id=p_owner and request_id=p_input->>'dispatchRequestId' for update;
 if found and binding.parts is distinct from p_input->'parts' then raise exception 'idempotency_conflict'; end if;
 if not found then insert into public.ai_dispatch_bindings values(p_owner,p_input->>'dispatchRequestId',p_input->'parts'); end if;
 for part in select value from jsonb_array_elements(p_input->'parts') loop
  result:=public.billing_reserve(p_owner,part||jsonb_build_object('leaseExpiresAt',p_input->>'leaseExpiresAt','dispatchEvidenceRef',p_input->>'dispatchEvidenceRef'));
  parts:=parts||jsonb_build_array(jsonb_build_object('stepId',part->>'stepId','request',result));
 end loop;
 return jsonb_build_object('dispatchRequestId',p_input->>'dispatchRequestId','parts',parts,'snapshotRevision',private.billing_revision(p_owner));
end $$;

create function private.billing_historical_charge(p_request public.ai_credit_requests) returns bigint
language plpgsql security definer set search_path='' as $$
declare provenance public.ai_accounting_evidence; charge numeric;
begin
 provenance:=private.billing_evidence(p_request.account_id,'historical-hold:'||p_request.id,'historical_hold');
 if provenance.facts-'reserveLedgerIds' is distinct from jsonb_build_object(
   'requestRecordId',p_request.id,'requestId',p_request.request_id,'periodId',p_request.period_id,
   'policyId',p_request.policy_id,'action',p_request.action,'reservedUnits',p_request.reserved_units::text,
   'createdAt',to_char(p_request.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
  or p_request.quote is not null or p_request.funding_kind<>'user_metered'
  or exists(select 1 from public.ai_resource_allocations allocation where allocation.request_record_id=p_request.id
    and (allocation.grant_id<>p_request.period_id or allocation.units<>p_request.reserved_units))
  then raise exception 'reconciliation_required'; end if;
 if not exists(select 1 from public.ai_provider_attempts attempt where attempt.request_record_id=p_request.id
     and attempt.attempt=p_request.last_attempt and attempt.outcome in ('active','committed','incident'))
  or exists(select 1 from public.ai_reconciliation_incidents incident where incident.request_record_id=p_request.id and incident.status='open')
  or not exists(select 1 from public.ai_provider_calls call where call.request_record_id=p_request.id
     and call.attempt=p_request.last_attempt and call.contributes)
  or exists(select 1 from public.ai_provider_calls call where call.request_record_id=p_request.id
     and call.attempt=p_request.last_attempt and call.contributes
     and (call.outcome<>'succeeded' or call.calculated_units is null or call.calculated_units<0
       or call.raw_authoritative_usage is null or call.provider_units is null or call.rate_id is null
       or call.policy_id<>p_request.policy_id))
  then raise exception 'reconciliation_required'; end if;
 select sum(call.calculated_units) into charge from public.ai_provider_calls call
  where call.request_record_id=p_request.id and call.attempt=p_request.last_attempt and call.contributes;
 if charge is null or charge<0 or charge>p_request.reserved_units then raise exception 'reconciliation_required'; end if;
 return charge::bigint;
end $$;

create function private.billing_terminal(p_owner uuid,p_request text,p_success boolean,p_ref text,p_sponsor boolean default false) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; g public.ai_budget_periods; a record; e public.ai_accounting_evidence; n timestamptz; live boolean;
 charge bigint; debit bigint; remainder bigint; historical boolean;
begin
 if not p_sponsor then perform private.billing_refuse_sponsor(p_owner,p_request); end if;
 perform private.billing_lock_owner(p_owner);
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_request for update;
 if not found then raise exception 'request_not_found'; end if;
 if (r.funding_kind='postmine_sponsored')<>p_sponsor then raise exception 'home_context_lost'; end if;
 if r.status in ('finalized','released','revoked') then
  if p_success and r.status<>'finalized' then raise exception 'request_cancelled'; end if;
  if p_success and r.status='finalized' and r.result_ref is distinct from p_ref then raise exception 'idempotency_conflict'; end if;
  return private.billing_request_result(r,'replay');
 end if;
 if p_success then
  e:=private.billing_evidence(p_owner,p_ref,'result');
  if e.facts->>'requestRecordId' is distinct from r.id::text
   or e.facts->>'kind' is distinct from (case r.resource when 'ai' then 'ai_result' else 'native_receipt' end)
   or (not p_sponsor and e.facts->>'payloadFingerprint' is distinct from r.quote->>'payloadFingerprint')
   or (p_sponsor and (e.facts->>'modelFingerprint' is distinct from r.model_fingerprint or r.router_start_id is null or r.dispatch_closed))
   then raise exception 'evidence_mismatch'; end if;
 else
  e:=private.billing_evidence(p_owner,p_ref,'no_send');
  if e.facts->>'requestRecordId' is distinct from r.id::text then raise exception 'evidence_mismatch'; end if;
 end if;
 historical:=r.funding_kind='user_metered' and r.quote is null;
 charge:=case when not p_success then 0 when historical then private.billing_historical_charge(r) else r.reserved_units end;
 n:=clock_timestamp();
 if r.funding_kind='user_metered' and not exists(select 1 from public.ai_resource_allocations where request_record_id=r.id) then
  insert into public.ai_resource_allocations values(r.id,r.period_id,r.reserved_units);
 end if;
 for a in select allocation.* from public.ai_resource_allocations allocation where request_record_id=r.id order by grant_id loop
  select * into g from public.ai_budget_periods where id=a.grant_id;
  live:=private.billing_live(g,n);
  if g.revoked_at is not null then raise exception 'order_revoked'; end if;
  debit:=case when not p_success then 0 when historical then charge else a.units end;
  remainder:=a.units-debit;
  update public.ai_budget_periods set reserved_units=reserved_units-a.units,
   spent_units=private.ai_checked_add(spent_units,debit),
   expired_units=case when not live then private.ai_checked_add(expired_units,remainder) else expired_units end where id=g.id;
  if debit>0 then insert into public.ai_budget_ledger(account_id,period_id,request_record_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,r.id,r.policy_id,'finalize',debit,'request:'||r.id||':terminal:debit:'||g.id,p_ref); end if;
  if remainder>0 then insert into public.ai_budget_ledger(account_id,period_id,request_record_id,policy_id,entry_type,amount_units,idempotency_key,spendable_release,reason)
   values(p_owner,g.id,r.id,r.policy_id,'release',remainder,'request:'||r.id||':terminal:release:'||g.id,live,p_ref); end if;
 end loop;
 update public.ai_credit_requests set status=case when p_success then 'finalized' else 'released' end,
  charged_units=charge,released_units=r.reserved_units-charge,
  result_ref=case when p_success then p_ref end,finalized_at=n,terminal_reason=p_ref,dispatch_closed=true where id=r.id returning * into r;
 return private.billing_request_result(r,'replay');
end $$;

create function private.billing_close_never_started_ai_locked(p_owner uuid,p_request text default null) returns void
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; n timestamptz; ref text;
begin
 for r in select request.* from public.ai_credit_requests request
  where request.account_id=p_owner and (p_request is null or request.request_id=p_request)
   and request.funding_kind='user_metered' and request.resource='ai' and request.quote is not null
   and request.reserved_units>0 and request.status='reserved' and request.lease_expires_at<=clock_timestamp()
  order by request.id for update loop
  n:=clock_timestamp();
  if r.lease_expires_at>n or r.router_start_id is not null or r.router_started_at is not null
   or r.dispatch_closed or r.dispatch_evidence_ref is not null or r.last_attempt<>0
   or r.result_ref is not null or r.reply_text is not null
   or r.quote->>'resource' is distinct from 'ai'
   or r.quote->>'actionId' is distinct from r.action
   or r.quote->>'costUnits' is distinct from r.reserved_units::text
   or r.action not in ('post_generate','reply_generate','ai_text_edit')
   or r.reserved_units not in (1000000,2000000,3000000)
   or coalesce(r.quote->'native','null'::jsonb)<>'null'::jsonb
   or exists(select 1 from public.ai_provider_attempts attempt where attempt.request_record_id=r.id)
   or exists(select 1 from public.ai_provider_calls call where call.request_record_id=r.id)
   or exists(select 1 from public.composer_generation_attempts attempt
     where attempt.user_id=p_owner and attempt.request_id=r.request_id)
   or exists(select 1 from public.project_chat_turns turn
     where turn.user_id=p_owner and turn.idempotency_key=r.request_id and turn.role='assistant')
   or exists(select 1 from public.ai_dispatch_bindings binding
     where binding.account_id=p_owner and (binding.request_id=r.request_id
       or exists(select 1 from jsonb_array_elements(binding.parts) part where part->>'requestId'=r.request_id)))
   or exists(select 1 from public.ai_accounting_evidence evidence
     where evidence.account_id=p_owner and evidence.kind in ('result','native_dispatch')
      and (evidence.facts->>'requestRecordId'=r.id::text or evidence.facts->>'requestId'=r.request_id))
   then continue; end if;
  ref:='never-started-expiry:'||r.id;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,p_owner,'no_send',
   jsonb_build_object('requestRecordId',r.id,'reason','never_started_expired','issuer','billing'));
  update public.ai_credit_requests set never_started_evidence_ref=ref where id=r.id;
  perform private.billing_terminal(p_owner,r.request_id,false,ref);
 end loop;
end $$;

create function public.billing_finalize(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 e:=private.billing_evidence(p_owner,p_input->'proof'->>'evidenceRef','result');
 if e.facts->>'kind' is distinct from p_input->'proof'->>'kind'
  or e.facts->>'resultFingerprint' is distinct from p_input->'proof'->>'resultFingerprint'
  or (e.facts->>'completedAt')::timestamptz is distinct from (p_input->'proof'->>'completedAt')::timestamptz then raise exception 'evidence_mismatch'; end if;
 return private.billing_terminal(p_owner,p_input->>'requestId',true,e.ref);
end $$;
create function public.billing_cancel(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; e public.ai_accounting_evidence; ref text;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if not found then raise exception 'request_not_found'; end if;
 if r.status in ('finalized','released','revoked') then return private.billing_request_result(r,'replay'); end if;
 if p_input->>'reason'='user_cancelled' and r.status='reserved'
  and r.quote is not null and r.router_start_id is null then
  ref:='user-cancel:'||r.id;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(ref,p_owner,'no_send',
   jsonb_build_object('requestRecordId',r.id,'reason','never_started','issuer','billing')) on conflict do nothing;
 else
  ref:=p_input->>'evidenceRef';
 end if;
 return private.billing_terminal(p_owner,r.request_id,false,ref);
end $$;

create function private.billing_refund_result(p_hold public.ai_paid_refund_holds,p_disposition text) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('holdId',p_hold.hold_id,'disposition',p_disposition,'state',p_hold.state,'firstOrderId',p_hold.first_order_id,
  'period',p_hold.period,'grantIds',to_jsonb(p_hold.grant_ids),'orderIds',to_jsonb(p_hold.order_ids),
  'deadlineInclusive',p_hold.deadline_inclusive,'snapshotRevision',private.billing_revision(p_hold.account_id));
$$;
create function public.billing_begin_paid_refund(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare h public.ai_paid_refund_holds; e public.ai_accounting_evidence; authorization_evidence public.ai_accounting_evidence;
 base public.ai_budget_periods; ids uuid[]; orders text[]; n timestamptz;
begin
 perform private.billing_lock_owner(p_owner);
 authorization_evidence:=private.billing_evidence(p_owner,p_input->>'operatorAuthorizationRef','operator_authorization');
 if authorization_evidence.facts->>'firstOrderId' is distinct from p_input->>'firstOrderId'
  or authorization_evidence.facts->>'holdId' is distinct from p_input->>'holdId' then raise exception 'evidence_mismatch'; end if;
 select * into h from public.ai_paid_refund_holds where account_id=p_owner and hold_id=p_input->>'holdId' for update;
 if found then
  if h.first_order_id is distinct from p_input->>'firstOrderId' or h.authorization_ref is distinct from authorization_evidence.ref
   then raise exception 'idempotency_conflict'; end if;
  return private.billing_refund_result(h,'replay');
 end if;
 select * into e from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order' and facts->>'orderId'=p_input->>'firstOrderId' for key share;
 if not found or e.facts->>'billingReason'<>'subscription_create' then raise exception 'refund_ineligible'; end if;
 if exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
  and (facts->>'createdAt')::timestamptz<(e.facts->>'createdAt')::timestamptz) then raise exception 'refund_ineligible'; end if;
 n:=clock_timestamp();
 if n>(e.facts->>'createdAt')::timestamptz+interval '7 days' then raise exception 'refund_ineligible'; end if;
 select * into base from public.ai_budget_periods where account_id=p_owner and order_id=p_input->>'firstOrderId'
  and source_kind='paid_base' and resource='ai';
 if not found then raise exception 'refund_ineligible'; end if;
 select array_agg(g.id order by g.id),array_agg(distinct g.order_id order by g.order_id) into ids,orders
  from public.ai_budget_periods g where account_id=p_owner and subscription_id=base.subscription_id and starts_at=base.starts_at
  and source_kind in ('paid_base','paid_delta');
 if exists(select 1 from public.ai_budget_periods where id=any(ids) and (spent_units>0 or reserved_units>0 or revoked_at is not null or refund_hold_id is not null))
  then raise exception 'refund_ineligible'; end if;
 insert into public.ai_paid_refund_holds(account_id,hold_id,first_order_id,authorization_ref,grant_ids,order_ids,period,deadline_inclusive,state)
 values(p_owner,p_input->>'holdId',p_input->>'firstOrderId',authorization_evidence.ref,ids,orders,e.facts->'period',
  (e.facts->>'createdAt')::timestamptz+interval '7 days','held') returning * into h;
 update public.ai_budget_periods set refund_hold_id=h.hold_id where id=any(ids);
 return private.billing_refund_result(h,'held');
end $$;

create function public.billing_revoke_paid_package(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; base public.ai_budget_periods; g public.ai_budget_periods;
 r public.ai_credit_requests; ids uuid[]; available bigint; n timestamptz; ref text:=p_input->>'confirmedEvidenceRef';
begin
 perform private.billing_lock_owner(p_owner);
 e:=private.billing_evidence(p_owner,ref,'refund');
 if e.facts->>'outcome'<>'confirmed_refund' or e.facts->>'orderId' is distinct from p_input->>'orderId'
  or e.facts->>'issuer' is distinct from p_input->>'issuer'
  or e.facts->>'providerRefundId' is distinct from p_input->>'refundOrRevokeId' then raise exception 'evidence_mismatch'; end if;
 select * into base from public.ai_budget_periods where account_id=p_owner and order_id=p_input->>'orderId'
  and source_kind='paid_base' and resource='ai';
 if not found then
  insert into public.ai_paid_revocations values(p_owner,p_input->>'orderId',e.ref) on conflict do nothing;
  return private.billing_grant_result(p_owner,'{}',case when found then 'applied' else 'replay' end);
 end if;
 select array_agg(id order by id) into ids from public.ai_budget_periods where account_id=p_owner
  and subscription_id=base.subscription_id and starts_at=base.starts_at and source_kind in ('paid_base','paid_delta');
 if base.revoked_at is not null then return private.billing_grant_result(p_owner,ids,'replay'); end if;
 n:=clock_timestamp();
 for g in select * from public.ai_budget_periods where id=any(ids) order by id loop
  insert into public.ai_paid_revocations values(p_owner,g.order_id,e.ref) on conflict do nothing;
  if g.revoked_at is not null then continue; end if;
  available:=private.ai_period_available(g);
  update public.ai_budget_periods set revoked_at=n,refund_hold_id=null,expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
  if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
   values(p_owner,g.id,g.policy_id,'expire',available,'revoke:'||g.id,e.ref); end if;
 end loop;
 for r in select request.* from public.ai_credit_requests request
  where request.account_id=p_owner and request.funding_kind='user_metered' and request.status in ('reserved','unknown')
   and exists(select 1 from public.ai_resource_allocations a where a.request_record_id=request.id and a.grant_id=any(ids))
  order by request.id for update loop
  for g in select source.* from public.ai_budget_periods source join public.ai_resource_allocations a on a.grant_id=source.id
   where a.request_record_id=r.id order by source.id loop
   select units into available from public.ai_resource_allocations where request_record_id=r.id and grant_id=g.id;
   update public.ai_budget_periods set reserved_units=reserved_units-available,
    expired_units=case when private.billing_live(g,n) then expired_units else private.ai_checked_add(expired_units,available) end where id=g.id;
   insert into public.ai_budget_ledger(account_id,period_id,request_record_id,policy_id,entry_type,amount_units,idempotency_key,spendable_release,reason)
    values(p_owner,g.id,r.id,r.policy_id,'release',available,'revoke-request:'||r.id||':'||g.id,private.billing_live(g,n),e.ref);
  end loop;
  update public.ai_credit_requests set status='revoked',released_units=r.reserved_units,
   dispatch_closed=true,finalized_at=n,terminal_reason=e.ref where id=r.id;
 end loop;
 return private.billing_grant_result(p_owner,ids,'applied');
end $$;

create function public.billing_resolve_paid_refund(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare h public.ai_paid_refund_holds; e public.ai_accounting_evidence; n timestamptz; g public.ai_budget_periods; available bigint;
begin
 perform private.billing_lock_owner(p_owner);
 select * into h from public.ai_paid_refund_holds where account_id=p_owner and hold_id=p_input->>'holdId' for update;
 if not found then raise exception 'refund_hold_not_found'; end if;
 e:=private.billing_evidence(p_owner,p_input->>'evidenceRef','refund');
 if e.facts->>'holdId' is distinct from h.hold_id or e.facts->>'orderId' is distinct from h.first_order_id
  or e.facts->>'outcome' is distinct from p_input->>'outcome' or e.facts->>'issuer' is distinct from p_input->>'issuer'
  or e.facts->>'providerRefundId' is distinct from p_input->>'providerRefundId' then raise exception 'evidence_mismatch'; end if;
 if h.state in ('released','revoked') then
  if h.resolution_ref is distinct from e.ref then raise exception 'refund_resolution_conflict'; end if;
  return private.billing_refund_result(h,'replay');
 end if;
 n:=clock_timestamp();
 if p_input->>'outcome'='confirmed_refund' then
  perform public.billing_revoke_paid_package(p_owner,jsonb_build_object('orderId',h.first_order_id,'refundOrRevokeId',p_input->>'providerRefundId',
   'holdId',h.hold_id,'confirmedEvidenceRef',e.ref,'issuer',p_input->>'issuer'));
 elsif p_input->>'outcome'='confirmed_no_refund' then
  for g in select * from public.ai_budget_periods where id=any(h.grant_ids) order by id loop
   update public.ai_budget_periods set refund_hold_id=null where id=g.id;
   if g.ends_at<=n then
    available:=private.ai_period_available(g);
    update public.ai_budget_periods set expired_units=private.ai_checked_add(expired_units,available) where id=g.id;
    if available>0 then insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason)
     values(p_owner,g.id,g.policy_id,'expire',available,'refund-expire:'||h.hold_id||':'||g.id,e.ref); end if;
   end if;
  end loop;
 elsif p_input->>'outcome'<>'unknown' then raise exception 'evidence_mismatch'; end if;
 update public.ai_paid_refund_holds set state=case p_input->>'outcome' when 'confirmed_refund' then 'revoked'
  when 'confirmed_no_refund' then 'released' else 'unknown' end,resolution_ref=e.ref,provider_refund_id=p_input->>'providerRefundId'
  where account_id=p_owner and hold_id=h.hold_id returning * into h;
 return private.billing_refund_result(h,'replay');
end $$;

create function private.billing_lock_sponsor(p_owner uuid,p_record uuid) returns public.ai_credit_requests
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; s public.home_scopes; a public.home_attempts; t public.home_targets;
begin
 select * into r from public.ai_credit_requests where id=p_record and account_id=p_owner and funding_kind='postmine_sponsored';
 if not found then raise exception 'request_not_found'; end if;
 select * into s from public.home_scopes where id=(r.sponsor_binding->>'scopeId')::uuid and user_id=p_owner for update;
 if not found then raise exception 'home_context_lost'; end if;
 select * into a from public.home_attempts where id=(r.sponsor_binding->'homeInvocation'->>'attemptId')::uuid and scope_id=s.id for update;
 if not found then raise exception 'home_context_lost'; end if;
 select * into t from public.home_targets where id=(r.sponsor_binding->>'cardId')::uuid and scope_id=s.id for update;
 if not found then raise exception 'home_context_lost'; end if;
 perform 1 from public.home_preparation_slots where card_id=t.id and scope_id=s.id and slot=(r.sponsor_binding->>'slotNumber')::integer for update;
 if not found then raise exception 'home_context_lost'; end if;
 perform private.billing_lock_owner(p_owner);
 select * into r from public.ai_credit_requests where id=p_record and account_id=p_owner and funding_kind='postmine_sponsored' for update;
 if not found then raise exception 'request_not_found'; end if;
 return r;
end $$;
create function public.billing_read_sponsored_request(p_user uuid,p_request_record_id uuid,p_result_ref text default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; e public.ai_accounting_evidence; v public.home_preparation_slots;
begin
 select * into r from public.ai_credit_requests where id=p_request_record_id and account_id=p_user and funding_kind='postmine_sponsored';
 if not found then return null; end if;
 r:=private.billing_lock_sponsor(p_user,r.id);
 select * into v from public.home_preparation_slots where card_id=(r.sponsor_binding->>'cardId')::uuid
  and scope_id=(r.sponsor_binding->>'scopeId')::uuid and slot=(r.sponsor_binding->>'slotNumber')::integer;
 if not found or v.payload_fingerprint is distinct from r.storage_fingerprint or v.request_id::text is distinct from r.request_id then return null; end if;
 if p_result_ref is not null then
  e:=private.billing_evidence(p_user,p_result_ref,'result');
  if e.facts->>'requestRecordId' is distinct from r.id::text or e.facts->>'modelFingerprint' is distinct from r.model_fingerprint
   or e.facts->>'storageFingerprint' is distinct from r.storage_fingerprint then return null; end if;
 end if;
 return private.billing_request_result(r,case when r.status in ('reserved','unknown') then 'joined' else 'replay' end)
  || r.sponsor_binding || jsonb_build_object('requestRecordId',r.id,'storageFingerprint',r.storage_fingerprint,
   'modelFingerprint',r.model_fingerprint,'payer','postmine','userDebit',0,'missionEligible',false,
   'result',case when p_result_ref is not null then e.facts||jsonb_build_object('resultRef',e.ref) end,
   'failureRetryEvidenceId',case when r.status='released' and r.dispatch_closed then r.terminal_reason end,
   'requestStartId',r.router_start_id,'startedAt',r.router_started_at,'dispatchClosed',r.dispatch_closed,
   'neverStartedEvidenceRef',r.never_started_evidence_ref);
end $$;

create function public.home_bind_sponsored_receipt(p_user uuid,p_workspace uuid,p_x text,p_attempt uuid,p_generation integer,p_token uuid,
 p_claim uuid,p_operation uuid,p_slot text,p_request uuid,p_payload_fingerprint text,
 p_expected_revision integer,p_operation_receipt_id text,p_admission_receipt_id text,p_request_record_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare gate jsonb; r public.ai_credit_requests; v public.home_preparation_slots; proof jsonb; disposition text;
begin
 gate:=public.home_lock_sponsored_claim(p_user,p_workspace,p_x,p_attempt,p_generation,p_token,p_claim,p_operation,p_slot,p_request,p_payload_fingerprint);
 r:=private.billing_lock_sponsor(p_user,p_request_record_id);
 gate:=public.home_lock_sponsored_claim(p_user,p_workspace,p_x,p_attempt,p_generation,p_token,p_claim,p_operation,p_slot,p_request,p_payload_fingerprint);
 proof:=public.billing_read_sponsored_request(p_user,r.id);
 if proof is null or r.storage_fingerprint is distinct from p_payload_fingerprint
  or r.sponsor_binding->>'homeClaimId' is distinct from p_claim::text
  or r.sponsor_binding->>'homeOperationId' is distinct from p_operation::text
  or r.sponsor_binding->>'slot' is distinct from p_slot
  or r.sponsor_binding->'homeInvocation' is distinct from jsonb_build_object('attemptId',p_attempt,'generation',p_generation,'invocationToken',p_token)
  or r.sponsor_binding->>'operationReceiptId' is distinct from p_operation_receipt_id
  or r.sponsor_binding->>'admissionReceiptId' is distinct from p_admission_receipt_id then raise exception 'idempotency_conflict'; end if;
 select * into v from public.home_preparation_slots where card_id=(gate->>'cardId')::uuid and slot=(r.sponsor_binding->>'slotNumber')::integer;
 if v.request_record_id is not null then
  if v.request_record_id is distinct from r.id or v.admission_receipt_id is distinct from p_admission_receipt_id
   or v.operation_receipt_id is distinct from p_operation_receipt_id
   or v.revision is distinct from (r.sponsor_binding->>'slotRevision')::integer then raise exception 'idempotency_conflict'; end if;
  disposition:=case when r.status in ('reserved','unknown') then 'joined' else 'replay' end;
 else
  if v.revision is distinct from p_expected_revision or (r.sponsor_binding->>'slotRevision')::integer<>v.revision+1 then raise exception 'home_revision_conflict'; end if;
  update public.home_preparation_slots set revision=revision+1,operation_receipt_id=p_operation_receipt_id,
   admission_receipt_id=p_admission_receipt_id,request_record_id=r.id,
   dispatch=jsonb_build_object('state','unknown','outcome','running','requestId',p_request,'admissionReceiptId',p_admission_receipt_id)
   where card_id=v.card_id and slot=v.slot returning * into v;
  disposition:='bound';
 end if;
 return jsonb_build_object('disposition',disposition,'revision',v.revision,'claimId',p_claim,'operationId',p_operation,'slot',p_slot,
  'requestId',p_request,'requestRecordId',r.id,'operationReceiptId',p_operation_receipt_id,'admissionReceiptId',p_admission_receipt_id,'dispatch',v.dispatch);
end $$;

create function public.billing_admit_sponsored_ai(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; t public.home_targets; r public.ai_credit_requests; gate jsonb; bound jsonb;
 policy public.ai_budget_policies; binding jsonb; operation_receipt text; admission_receipt text; slot_number integer;
begin
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId';
 if found then
  if r.funding_kind<>'postmine_sponsored' then raise exception 'idempotency_conflict'; end if;
  r:=private.billing_lock_sponsor(p_owner,r.id);
  if r.storage_fingerprint is distinct from p_input->>'storageFingerprint'
   or r.model_fingerprint is distinct from p_input->>'modelFingerprint'
   or r.sponsor_binding->>'homeClaimId' is distinct from p_input->>'homeClaimId'
   or r.sponsor_binding->>'homeOperationId' is distinct from p_input->>'homeOperationId'
   or r.sponsor_binding->>'slot' is distinct from p_input->>'slot'
   or (r.sponsor_binding->>'slotRevision')::integer-1 is distinct from (p_input->>'slotRevision')::integer
   or r.sponsor_binding->'homeInvocation' is distinct from p_input->'homeInvocation' then raise exception 'idempotency_conflict'; end if;
  bound:=public.billing_read_sponsored_request(p_owner,r.id);
  if bound is null then raise exception 'home_context_lost'; end if;
  return bound;
 end if;
 select target.* into t from public.home_targets target join public.home_scopes scope on scope.id=target.scope_id
  where scope.user_id=p_owner and target.claim_id=(p_input->>'homeClaimId')::uuid
   and target.preparation_operation_id=(p_input->>'homeOperationId')::uuid;
 if not found then raise exception 'home_context_lost'; end if;
 select * into s from public.home_scopes where id=t.scope_id;
 gate:=public.home_lock_sponsored_claim(p_owner,s.workspace_id,s.x_account_id,
  (p_input->'homeInvocation'->>'attemptId')::uuid,(p_input->'homeInvocation'->>'generation')::integer,
  (p_input->'homeInvocation'->>'invocationToken')::uuid,t.claim_id,t.preparation_operation_id,p_input->>'slot',
  (p_input->>'requestId')::uuid,p_input->>'storageFingerprint');
 perform private.billing_lock_owner(p_owner);
 if p_input->>'storageFingerprint' !~ '^[a-f0-9]{64}$' or p_input->>'modelFingerprint' !~ '^[a-f0-9]{64}$' then raise exception 'idempotency_conflict'; end if;
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if found then
  if r.funding_kind<>'postmine_sponsored' or r.storage_fingerprint is distinct from p_input->>'storageFingerprint'
   or r.model_fingerprint is distinct from p_input->>'modelFingerprint'
   or r.sponsor_binding->>'homeClaimId' is distinct from p_input->>'homeClaimId'
   or r.sponsor_binding->>'homeOperationId' is distinct from p_input->>'homeOperationId'
   or r.sponsor_binding->>'slot' is distinct from p_input->>'slot'
   or (r.sponsor_binding->>'slotRevision')::integer-1 is distinct from (p_input->>'slotRevision')::integer
   or r.sponsor_binding->'homeInvocation' is distinct from p_input->'homeInvocation' then raise exception 'idempotency_conflict'; end if;
  return public.billing_read_sponsored_request(p_owner,r.id)||jsonb_build_object('disposition',case when r.status in ('reserved','unknown') then 'joined' else 'replay' end);
 end if;
 select * into policy from public.ai_budget_policies where version='billing-v2-free';
 if not found or not exists(select 1 from public.ai_budget_rates where policy_id=policy.id) then raise exception 'cost_policy_unavailable'; end if;
 select sponsor_binding->>'operationReceiptId' into operation_receipt from public.ai_credit_requests
  where account_id=p_owner and funding_kind='postmine_sponsored' and sponsor_binding->>'homeOperationId'=p_input->>'homeOperationId' limit 1;
 operation_receipt:=coalesce(operation_receipt,'operation:'||gen_random_uuid()); admission_receipt:='admission:'||gen_random_uuid();
 slot_number:=case p_input->>'slot' when 'own_2' then 2 when 'own_3' then 3 else 1 end;
 binding:=jsonb_build_object('scopeId',s.id,'cardId',t.id,'workspaceId',s.workspace_id,'xAccountId',s.x_account_id,
  'homeClaimId',t.claim_id,'homeOperationId',t.preparation_operation_id,'slot',p_input->>'slot','slotNumber',slot_number,
  'homeInvocation',p_input->'homeInvocation','slotRevision',(p_input->>'slotRevision')::integer+1,
  'operationReceiptId',operation_receipt,'admissionReceiptId',admission_receipt,'providerCostPolicyVersion',policy.version);
 insert into public.ai_credit_requests(account_id,request_id,policy_id,action,funding_kind,reserved_units,lease_expires_at,
  storage_fingerprint,model_fingerprint,sponsor_binding)
 values(p_owner,p_input->>'requestId',policy.id,'home_initial','postmine_sponsored',0,
  (select expires_at from public.home_attempts where id=(p_input->'homeInvocation'->>'attemptId')::uuid),
  p_input->>'storageFingerprint',p_input->>'modelFingerprint',binding) returning * into r;
 bound:=public.home_bind_sponsored_receipt(p_owner,s.workspace_id,s.x_account_id,
  (p_input->'homeInvocation'->>'attemptId')::uuid,(p_input->'homeInvocation'->>'generation')::integer,
  (p_input->'homeInvocation'->>'invocationToken')::uuid,t.claim_id,t.preparation_operation_id,p_input->>'slot',
  (p_input->>'requestId')::uuid,p_input->>'storageFingerprint',(p_input->>'slotRevision')::integer,operation_receipt,admission_receipt,r.id);
 return public.billing_read_sponsored_request(p_owner,r.id)||jsonb_build_object('disposition','admitted');
end $$;

create function public.billing_start_sponsored_ai(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; v public.home_preparation_slots; a public.home_attempts; s public.home_scopes; n timestamptz;
begin
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' and funding_kind='postmine_sponsored';
 if not found then raise exception 'request_not_found'; end if;
 r:=private.billing_lock_sponsor(p_owner,r.id); n:=clock_timestamp();
 if r.storage_fingerprint is distinct from p_input->>'storageFingerprint' or r.model_fingerprint is distinct from p_input->>'modelFingerprint'
  or r.sponsor_binding->'homeInvocation' is distinct from p_input->'homeInvocation'
  or r.sponsor_binding->>'admissionReceiptId' is distinct from p_input->>'admissionReceiptId'
  or (r.sponsor_binding->>'slotRevision')::integer is distinct from (p_input->>'slotRevision')::integer then raise exception 'idempotency_conflict'; end if;
 if r.dispatch_closed or r.status not in ('reserved','unknown') then return jsonb_build_object('started',false,'disposition','terminal'); end if;
 if r.router_start_id is not null then return jsonb_build_object('started',false,'disposition','already_started'); end if;
 select * into v from public.home_preparation_slots where card_id=(r.sponsor_binding->>'cardId')::uuid and slot=(r.sponsor_binding->>'slotNumber')::integer;
 select * into a from public.home_attempts where id=(r.sponsor_binding->'homeInvocation'->>'attemptId')::uuid;
 select * into s from public.home_scopes where id=a.scope_id;
 if v.revision is distinct from (p_input->>'slotRevision')::integer or v.request_record_id is distinct from r.id
  or v.payload_fingerprint is distinct from r.storage_fingerprint or v.admission_receipt_id is distinct from p_input->>'admissionReceiptId'
  or a.expires_at<=n or a.invocation_state not in ('scheduled','running') or s.current_attempt_id is distinct from a.id
  or a.generation is distinct from (p_input->'homeInvocation'->>'generation')::integer
  or a.invocation_token is distinct from (p_input->'homeInvocation'->>'invocationToken')::uuid
  or exists(select 1 from public.home_targets where id=v.card_id and handled_at is not null)
  or not exists(select 1 from public.social_accounts where workspace_id=s.workspace_id and platform='x' and disconnected_at is null and meta->>'xUserId'=s.x_account_id)
 then return jsonb_build_object('started',false,'disposition','context_lost'); end if;
 update public.ai_credit_requests set router_start_id=gen_random_uuid(),router_started_at=n where id=r.id returning * into r;
 return jsonb_build_object('started',true,'requestStartId',r.router_start_id);
end $$;

create function public.home_apply_sponsored_result(p_user uuid,p_workspace uuid,p_x text,p_claim uuid,p_operation uuid,p_slot text,
 p_request uuid,p_request_record_id uuid,p_admission_receipt_id text,p_payload_fingerprint text,p_expected_revision integer,p_result_ref text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; s public.home_scopes; t public.home_targets; v public.home_preparation_slots;
 result jsonb; text_value text; result_dispatch jsonb; slot_number integer; draft public.home_draft_refs; failure_ref text;
begin
 r:=private.billing_lock_sponsor(p_user,p_request_record_id);
 select * into s from public.home_scopes where id=(r.sponsor_binding->>'scopeId')::uuid;
 result:=public.billing_read_sponsored_request(p_user,r.id,p_result_ref);
 if result is null or s.workspace_id is distinct from p_workspace or s.x_account_id is distinct from p_x
  or r.request_id is distinct from p_request::text or r.storage_fingerprint is distinct from p_payload_fingerprint
  or r.sponsor_binding->>'homeClaimId' is distinct from p_claim::text
  or r.sponsor_binding->>'homeOperationId' is distinct from p_operation::text
  or r.sponsor_binding->>'slot' is distinct from p_slot
  or r.sponsor_binding->>'admissionReceiptId' is distinct from p_admission_receipt_id
  then raise exception 'idempotency_conflict'; end if;
 select * into t from public.home_targets where id=(r.sponsor_binding->>'cardId')::uuid;
 slot_number:=(r.sponsor_binding->>'slotNumber')::integer;
 select * into v from public.home_preparation_slots where card_id=t.id and slot=slot_number;
 if v.request_record_id is distinct from r.id or v.admission_receipt_id is distinct from p_admission_receipt_id
  or v.payload_fingerprint is distinct from p_payload_fingerprint then raise exception 'idempotency_conflict'; end if;
 if v.dispatch->>'state'='succeeded' then
  if r.result_ref is distinct from p_result_ref then raise exception 'idempotency_conflict'; end if;
  return jsonb_build_object('disposition','replay','revision',v.revision,'dispatch',v.dispatch,'resultRef',r.result_ref);
 end if;
 if v.revision is distinct from p_expected_revision or v.revision is distinct from (r.sponsor_binding->>'slotRevision')::integer
  then raise exception 'home_revision_conflict'; end if;
 begin
 text_value:=result->'result'->>'text';
 if text_value is null or btrim(text_value)='' or (result->'result'->>'weightedLength')::integer<=0
  or (result->'result'->>'weightedLength')::integer>(result->'result'->>'allowedWeightedLength')::integer
  or exists(select 1 from public.home_preparation_slots sibling where sibling.card_id=t.id and sibling.slot<>slot_number
   and sibling.text is not null and btrim(sibling.text)=btrim(text_value)) then raise exception 'result_commit_failed'; end if;
 if r.router_start_id is null or (r.status<>'finalized' and r.dispatch_closed) then raise exception 'home_context_lost'; end if;
 perform private.billing_terminal(p_user,r.request_id,true,p_result_ref,true);
 result_dispatch:=jsonb_build_object('state','succeeded','requestId',p_request,'admissionReceiptId',p_admission_receipt_id);
 update public.home_preparation_slots set text=text_value,dispatch=result_dispatch,revision=revision+1
  where card_id=t.id and slot=slot_number returning * into v;
 select * into draft from public.home_draft_refs where card_id=t.id and variant=slot_number for update;
 if found and not draft.manual and draft.native_request_id is null and draft.text='' then
  update public.home_draft_refs set text=text_value,revision=revision+1 where id=draft.id;
 end if;
 update public.home_targets set ready=(select bool_and(slot.dispatch->>'state'='succeeded') from public.home_preparation_slots slot where slot.card_id=t.id)
  where id=t.id;
 return jsonb_build_object('disposition','applied','revision',v.revision,'dispatch',v.dispatch,'resultRef',p_result_ref);
 exception when raise_exception then
  if sqlerrm not in ('result_commit_failed','home_context_lost') then raise; end if;
  failure_ref:='home-result-rejected:'||r.id||':'||p_result_ref;
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts)
   values(failure_ref,p_user,'no_send',jsonb_build_object('requestRecordId',r.id,
    'reason','result_rejected','resultRef',p_result_ref,'issuer','home')) on conflict do nothing;
  perform private.billing_terminal(p_user,r.request_id,false,failure_ref,true);
  result_dispatch:=jsonb_build_object('state','dispatched_failed','requestId',p_request,
   'admissionReceiptId',p_admission_receipt_id,'failureRetryEvidenceId',failure_ref);
  update public.home_preparation_slots set dispatch=result_dispatch,revision=revision+1
   where card_id=t.id and slot=slot_number returning * into v;
  return jsonb_build_object('disposition','rejected','revision',v.revision,'dispatch',v.dispatch,'resultRef',null);
 end;
end $$;

create function public.home_reconcile_preparation(p_user uuid,p_workspace uuid,p_x text,p_claim uuid,p_operation uuid,p_expected_revision integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.home_scopes; t public.home_targets; a public.home_attempts; v public.home_preparation_slots; r public.ai_credit_requests;
 response jsonb:='[]'; row_result jsonb; ref text; lost boolean; n timestamptz;
begin
 s:=private.home_scope(p_user,p_workspace,p_x);
 select * into t from public.home_targets where scope_id=s.id and claim_id=p_claim and preparation_operation_id=p_operation;
 if not found then raise exception 'home_context_lost'; end if;
 perform 1 from public.home_attempts where id in (select (request.sponsor_binding->'homeInvocation'->>'attemptId')::uuid
  from public.ai_credit_requests request where request.account_id=p_user and request.funding_kind='postmine_sponsored'
   and request.sponsor_binding->>'cardId'=t.id::text) order by id for update;
 perform 1 from public.home_targets where id=t.id for update;
 perform 1 from public.home_preparation_slots where card_id=t.id order by slot for update;
 perform private.billing_lock_owner(p_user); n:=clock_timestamp();
 for v in select * from public.home_preparation_slots where card_id=t.id order by slot loop
  if v.request_record_id is null then continue; end if;
  select * into r from public.ai_credit_requests where account_id=p_user and id=v.request_record_id and funding_kind='postmine_sponsored' for update;
  if not found or r.storage_fingerprint is distinct from v.payload_fingerprint or r.sponsor_binding->>'admissionReceiptId' is distinct from v.admission_receipt_id
   then raise exception 'idempotency_conflict'; end if;
  if v.revision is distinct from p_expected_revision and v.dispatch->>'state'<>'succeeded' then raise exception 'home_revision_conflict'; end if;
  ref:=r.result_ref;
  if ref is null and r.status in ('reserved','unknown') then
   select evidence.ref into ref from public.ai_accounting_evidence evidence where evidence.account_id=p_user
    and evidence.kind='result' and evidence.facts->>'requestRecordId'=r.id::text
    and evidence.facts->>'modelFingerprint'=r.model_fingerprint
    and evidence.facts->>'storageFingerprint'=r.storage_fingerprint order by evidence.ref limit 1;
  end if;
  if ref is not null then
   row_result:=public.home_apply_sponsored_result(p_user,p_workspace,p_x,p_claim,p_operation,r.sponsor_binding->>'slot',
    r.request_id::uuid,r.id,v.admission_receipt_id,v.payload_fingerprint,v.revision,ref);
  elsif r.router_start_id is null and not r.dispatch_closed and r.status='reserved'
   and not exists(select 1 from public.ai_provider_attempts where request_record_id=r.id)
   and not exists(select 1 from public.ai_provider_calls where request_record_id=r.id) then
   select * into a from public.home_attempts where id=(r.sponsor_binding->'homeInvocation'->>'attemptId')::uuid;
   lost:=s.current_attempt_id is distinct from a.id or a.expires_at<=n or a.invocation_state not in ('scheduled','running')
    or a.generation is distinct from (r.sponsor_binding->'homeInvocation'->>'generation')::integer
    or a.invocation_token is distinct from (r.sponsor_binding->'homeInvocation'->>'invocationToken')::uuid;
   if lost then
    ref:='sponsored-never-started:'||r.id;
    insert into public.ai_accounting_evidence(ref,account_id,kind,facts)
     values(ref,p_user,'no_send',jsonb_build_object('requestRecordId',r.id,'reason','original_authority_lost')) on conflict do nothing;
    perform private.billing_terminal(p_user,r.request_id,false,ref,true);
    update public.ai_credit_requests set never_started_evidence_ref=ref where id=r.id;
    update public.home_preparation_slots set dispatch=jsonb_build_object('state','dispatched_failed','requestId',r.request_id,
     'admissionReceiptId',v.admission_receipt_id,'failureRetryEvidenceId',ref),revision=revision+1 where card_id=v.card_id and slot=v.slot returning * into v;
   end if;
   row_result:=jsonb_build_object('revision',v.revision,'dispatch',v.dispatch,'resultRef',null);
  else
   row_result:=jsonb_build_object('revision',v.revision,'dispatch',v.dispatch,'resultRef',null);
  end if;
  response:=response||jsonb_build_array(row_result||jsonb_build_object('slot',r.sponsor_binding->>'slot'));
 end loop;
 return jsonb_build_object('slots',response);
end $$;

create function public.billing_reconcile(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence; r public.ai_credit_requests; member public.ai_billing_release_members;
 paid_proof public.ai_accounting_evidence; transition jsonb;
 evidence jsonb:=p_input->'evidence'; response jsonb; ids uuid[];
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 select * into e from public.ai_accounting_evidence where account_id=p_owner and ref=evidence->>'evidenceRef' for key share;
 if not found then raise exception 'evidence_unavailable'; end if;
 if e.facts->>'issuer' is distinct from evidence->>'issuer' then raise exception 'evidence_mismatch'; end if;
 if p_input->>'orderId' is not null and e.facts->>'orderId' is distinct from p_input->>'orderId' then raise exception 'evidence_mismatch'; end if;
 if evidence->>'kind'='provider_order' and e.kind='paid_order' then
  return public.billing_apply_paid_package(p_owner,e.facts||jsonb_build_object('evidenceRef',e.ref));
 elsif evidence->>'kind'='starter_lifecycle' and e.kind in ('permanent_create','permanent_convert') then
  return public.billing_grant_starter(p_owner,jsonb_build_object('authority',e.kind,'lifecycleRef',e.ref));
 elsif evidence->>'kind'='provider_refund' and e.kind='refund' then
  if e.facts->>'holdId' is not null then
   response:=public.billing_resolve_paid_refund(p_owner,e.facts||jsonb_build_object('evidenceRef',e.ref));
   select array_agg(value::uuid) into ids from jsonb_array_elements_text(response->'grantIds');
   return private.billing_grant_result(p_owner,coalesce(ids,'{}'::uuid[]),'preserved');
  elsif e.facts->>'outcome'='confirmed_refund' then
   return public.billing_revoke_paid_package(p_owner,jsonb_build_object('orderId',e.facts->>'orderId',
    'refundOrRevokeId',e.facts->>'providerRefundId','holdId',null,'confirmedEvidenceRef',e.ref,'issuer',e.facts->>'issuer'));
  else raise exception 'reconciliation_required'; end if;
 elsif evidence->>'kind'='legacy_exit' and e.kind='legacy_exit' then
  select * into member from public.ai_billing_release_members where account_id=p_owner and legacy_proof_ref=e.facts->>'originalProofRef';
  if not found then raise exception 'cohort_mismatch'; end if;
  if e.facts->>'kind'='mapped_renewal' then
   select * into paid_proof from public.ai_accounting_evidence where account_id=p_owner and kind='paid_order'
    and facts->>'orderId'=e.facts->>'orderId' order by ref limit 1 for key share;
   if not found then raise exception 'evidence_unavailable'; end if;
   return public.billing_apply_paid_package(p_owner,paid_proof.facts||jsonb_build_object('evidenceRef',paid_proof.ref));
  else
   transition:=jsonb_build_object('kind',e.facts->>'kind','originalProofRef',e.facts->>'originalProofRef',
    'subscriptionId',e.facts->>'subscriptionId','endedAt',e.facts->>'endedAt',
    'providerObservedAt',e.facts->>'providerObservedAt','evidenceRef',e.ref);
  end if;
  return private.billing_free_launch_init(p_owner,jsonb_build_object('initializerKind','billing_v2_free_launch',
   'cohortRef',member.release_ref,'transitionRef',transition));
 elsif evidence->>'kind' in ('ai_committed','native_confirmed_success') and e.kind='result' then
  if e.facts->>'kind' is distinct from (case evidence->>'kind' when 'ai_committed' then 'ai_result' else 'native_receipt' end) then raise exception 'evidence_mismatch'; end if;
  return private.billing_terminal(p_owner,p_input->>'requestId',true,e.ref);
 elsif evidence->>'kind' in ('ai_not_committed','native_confirmed_no_send') and e.kind='no_send' then
  return private.billing_terminal(p_owner,p_input->>'requestId',false,e.ref);
 end if;
 raise exception 'reconciliation_required';
end $$;

drop trigger ai_grant_registered_starter on public.billing_account;
drop function private.ai_grant_registered_starter();
create function private.billing_capture_permanent_lifecycle() returns trigger
language plpgsql security definer set search_path='' as $$
declare authority text; ref text;
begin
 if new.is_anonymous is distinct from false then return new; end if;
 if tg_op='INSERT' then authority:='permanent_create';
 elsif old.is_anonymous=true then authority:='permanent_convert';
 else return new; end if;
 perform pg_advisory_xact_lock(hashtextextended(new.id::text,0));
 ref:='lifecycle:'||gen_random_uuid();
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts)
  values(ref,new.id,authority,jsonb_build_object('authority',authority,'ownerId',new.id,'issuer','auth.users'));
 if exists(select 1 from public.billing_account where owner_id=new.id) then
  perform public.billing_grant_starter(new.id,jsonb_build_object('authority',authority,'lifecycleRef',ref));
 end if;
 return new;
end $$;
create trigger billing_capture_permanent_lifecycle after insert or update of is_anonymous on auth.users
 for each row execute function private.billing_capture_permanent_lifecycle();
create function private.billing_registered_account() returns trigger
language plpgsql security definer set search_path='' as $$
declare e public.ai_accounting_evidence;
begin
 select * into e from public.ai_accounting_evidence where account_id=new.owner_id and kind in ('permanent_create','permanent_convert')
  order by achieved_at,ref limit 1;
 if found then perform public.billing_grant_starter(new.owner_id,jsonb_build_object('authority',e.kind,'lifecycleRef',e.ref)); end if;
 return new;
end $$;
create trigger billing_registered_account after insert on public.billing_account
 for each row execute function private.billing_registered_account();

create function private.billing_source_identity() returns trigger
language plpgsql set search_path='' as $$
begin
 if (new.id,new.account_id,new.tier,new.policy_id,new.period_key,new.starts_at,new.ends_at,
     new.anchor_day,new.anchor_time,new.grant_units,new.resource,new.source_kind,new.evidence_ref,
     new.base_grant_id,new.subscription_id,new.order_id)
  is distinct from
    (old.id,old.account_id,old.tier,old.policy_id,old.period_key,old.starts_at,old.ends_at,
     old.anchor_day,old.anchor_time,old.grant_units,old.resource,old.source_kind,old.evidence_ref,
     old.base_grant_id,old.subscription_id,old.order_id) then raise exception 'evidence_mismatch'; end if;
 if (old.retired_at is not null and new.retired_at is distinct from old.retired_at)
  or (old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at) then raise exception 'order_revoked'; end if;
 return new;
end $$;
create trigger billing_source_identity before update on public.ai_budget_periods
 for each row execute function private.billing_source_identity();
create function private.billing_request_identity() returns trigger
language plpgsql set search_path='' as $$
begin
 if tg_op='INSERT' then
  if new.funding_kind='user_metered' and new.quote is null then raise exception 'reconciliation_required'; end if;
  return new;
 end if;
 if (new.id,new.account_id,new.request_id,new.period_id,new.policy_id,new.action,new.funding_kind,
     new.resource,new.quote,new.storage_fingerprint,new.model_fingerprint,new.sponsor_binding,
     new.legacy_proof_ref,new.dispatch_evidence_ref,new.reserved_units,new.created_at)
  is distinct from
    (old.id,old.account_id,old.request_id,old.period_id,old.policy_id,old.action,old.funding_kind,
     old.resource,old.quote,old.storage_fingerprint,old.model_fingerprint,old.sponsor_binding,
     old.legacy_proof_ref,old.dispatch_evidence_ref,old.reserved_units,old.created_at) then raise exception 'idempotency_conflict'; end if;
 if (old.dispatch_closed and not new.dispatch_closed)
  or (old.router_start_id is not null and (new.router_start_id,new.router_started_at)
      is distinct from (old.router_start_id,old.router_started_at))
  or (old.status in ('finalized','released','revoked') and
      (new.status,new.charged_units,new.released_units,new.result_ref,new.finalized_at)
      is distinct from (old.status,old.charged_units,old.released_units,old.result_ref,old.finalized_at))
  then raise exception 'idempotency_conflict'; end if;
 return new;
end $$;
create trigger billing_request_identity before insert or update on public.ai_credit_requests
 for each row execute function private.billing_request_identity();

create function private.billing_release_coverage(p_release text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare release public.ai_billing_releases; unclassified bigint; uninitialized bigint; deferred bigint;
begin
 select * into release from public.ai_billing_releases where ref=p_release for update;
 if not found or release.state not in ('approved','executing') then raise exception 'release_not_approved'; end if;
 select count(*) into unclassified from auth.users u where u.is_anonymous=false
  and not exists(select 1 from public.ai_billing_release_members m where m.account_id=u.id and m.release_ref=p_release)
  and not exists(select 1 from public.ai_budget_periods g where g.account_id=u.id and g.source_kind='permanent_starter');
 select count(*) into uninitialized from public.ai_billing_release_members m where m.release_ref=p_release
  and m.classification='immediate_free' and not exists(select 1 from public.ai_budget_periods g
   where g.account_id=m.account_id and g.source_kind='billing_v2_free_launch');
 select count(*) into deferred from public.ai_billing_release_members m where m.release_ref=p_release
  and m.classification='deferred_legacy_paid' and not exists(select 1 from public.ai_budget_periods g
   where g.account_id=m.account_id and g.source_kind='billing_v2_free_launch');
 return jsonb_build_object('unclassified',unclassified,'eligibleUninitialized',uninitialized,
  'verifiedLegacyPaidDeferred',deferred,'activationAllowed',unclassified=0 and uninitialized=0);
end $$;

create function public.billing_record_provider_call(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; existing public.ai_provider_calls; rate public.ai_budget_rates;
 call_attempt integer:=(p_input->>'attempt')::integer; quantity bigint:=(p_input->>'providerUnits')::bigint;
 contribution boolean:=(p_input->>'contributes')::boolean; amount bigint; fingerprint text:=p_input->>'modelFingerprint';
begin
 if p_input->>'accountId' is distinct from p_owner::text or call_attempt<=0
  or btrim(coalesce(p_input->>'callId',''))='' or btrim(coalesce(p_input->>'provider',''))=''
  or btrim(coalesce(p_input->>'model',''))='' or btrim(coalesce(p_input->>'usageKind',''))=''
  or p_input->>'outcome' not in ('succeeded','failed','rejected','missing_usage','malformed_usage')
  or contribution is null or quantity<0 then raise exception 'evidence_mismatch'; end if;
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId';
 if not found then raise exception 'request_not_found'; end if;
 if r.funding_kind='postmine_sponsored' then
  r:=private.billing_lock_sponsor(p_owner,r.id);
  if fingerprint is distinct from r.model_fingerprint or r.router_start_id is null then raise exception 'evidence_mismatch'; end if;
 else
  perform private.billing_lock_owner(p_owner);
  select * into r from public.ai_credit_requests where id=r.id for update;
  if fingerprint is not null then raise exception 'evidence_mismatch'; end if;
 end if;
 select * into existing from public.ai_provider_calls where request_record_id=r.id and call_id=p_input->>'callId';
 if found then
  if (existing.attempt,existing.provider,existing.model,existing.usage_kind,existing.raw_authoritative_usage,
      existing.provider_units,existing.rate_id,existing.contributes,existing.outcome,existing.model_fingerprint)
   is distinct from (call_attempt,p_input->>'provider',p_input->>'model',p_input->>'usageKind',
      nullif(p_input->'rawAuthoritativeUsage','null'::jsonb),quantity,(p_input->>'rateId')::uuid,
      contribution,p_input->>'outcome',fingerprint) then raise exception 'idempotency_conflict'; end if;
  return jsonb_build_object('outcome','replay','attempt',existing.attempt,'callId',existing.call_id,'calculatedUnits',existing.calculated_units::text);
 end if;
 if r.status not in ('reserved','unknown') or r.dispatch_closed then raise exception 'request_cancelled'; end if;
 if call_attempt<r.last_attempt or call_attempt>r.last_attempt+1 then raise exception 'evidence_mismatch'; end if;
 if p_input->>'rateId' is not null then
  select * into rate from public.ai_budget_rates where id=(p_input->>'rateId')::uuid and policy_id=r.policy_id
   and provider=p_input->>'provider' and model=p_input->>'model' and usage_kind=p_input->>'usageKind';
  if not found or quantity is null then raise exception 'evidence_mismatch'; end if;
  amount:=private.ai_calculate_rated_units(quantity,rate.rate_nano_usd_per_million);
 elsif quantity is not null then raise exception 'evidence_mismatch'; end if;
 if contribution and p_input->>'outcome'='succeeded'
  and (nullif(p_input->'rawAuthoritativeUsage','null'::jsonb) is null or rate.id is null) then raise exception 'evidence_mismatch'; end if;
 if contribution and p_input->>'outcome' in ('failed','rejected') then raise exception 'evidence_mismatch'; end if;
 insert into public.ai_provider_attempts(request_record_id,account_id,attempt,model_fingerprint)
  values(r.id,p_owner,call_attempt,fingerprint) on conflict(request_record_id,attempt) do nothing;
 if not exists(select 1 from public.ai_provider_attempts a where a.request_record_id=r.id and a.attempt=call_attempt
  and a.model_fingerprint is not distinct from fingerprint and a.outcome='active') then raise exception 'evidence_mismatch'; end if;
 insert into public.ai_provider_calls(request_record_id,account_id,attempt,call_id,policy_id,rate_id,provider,model,usage_kind,
  raw_authoritative_usage,provider_units,rate_nano_usd_per_million,calculated_units,contributes,outcome,model_fingerprint)
 values(r.id,p_owner,call_attempt,p_input->>'callId',r.policy_id,rate.id,p_input->>'provider',p_input->>'model',p_input->>'usageKind',
  nullif(p_input->'rawAuthoritativeUsage','null'::jsonb),quantity,rate.rate_nano_usd_per_million,amount,contribution,p_input->>'outcome',fingerprint);
 update public.ai_credit_requests set last_attempt=greatest(last_attempt,call_attempt) where id=r.id;
 return jsonb_build_object('outcome','recorded','attempt',call_attempt,'callId',p_input->>'callId','calculatedUnits',amount::text);
end $$;

create function public.billing_commit_ai_text(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; evidence public.ai_accounting_evidence; result_ref text; n timestamptz;
 artifact text:=p_input->>'text'; actual_weight integer:=(p_input->>'weightedLength')::integer;
 ceiling integer:=(p_input->>'allowedWeightedLength')::integer; applied jsonb; facts jsonb;
begin
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId';
 if not found then raise exception 'request_not_found'; end if;
 if r.funding_kind='postmine_sponsored' then
  r:=private.billing_lock_sponsor(p_owner,r.id);
  if r.model_fingerprint is distinct from p_input->>'modelFingerprint'
   or r.storage_fingerprint is distinct from p_input->>'storageFingerprint' then raise exception 'idempotency_conflict'; end if;
 else
  perform private.billing_lock_owner(p_owner);
  select * into r from public.ai_credit_requests where id=r.id for update;
  if r.quote->>'payloadFingerprint' is distinct from p_input->>'payloadFingerprint'
   or p_input->>'modelFingerprint' is not null then raise exception 'idempotency_conflict'; end if;
 end if;
 if r.resource<>'ai' then raise exception 'evidence_mismatch'; end if;
 if r.status='finalized' then
  if r.reply_text is distinct from artifact then raise exception 'idempotency_conflict'; end if;
  return private.billing_request_result(r,'replay');
 end if;
 if r.status not in ('reserved','unknown') or r.dispatch_closed then raise exception 'request_cancelled'; end if;
 if r.router_start_id is null then raise exception 'result_commit_failed'; end if;
 if artifact is null or btrim(artifact)='' or actual_weight is null or ceiling is null
  or actual_weight<=0 or ceiling<=0 or ceiling>25000 or actual_weight>ceiling
  or (r.action='ai_text_edit' and char_length(artifact)>case r.reserved_units
    when 1000000 then 280 when 2000000 then 1000 else 25000 end)
  then raise exception 'result_commit_failed'; end if;
 n:=clock_timestamp(); result_ref:='ai-result:'||r.id;
 facts:=jsonb_build_object('requestRecordId',r.id,'kind','ai_result','text',artifact,
  'resultFingerprint',encode(sha256(convert_to(artifact,'UTF8')),'hex'),'completedAt',n,
  'weightedLength',actual_weight,'allowedWeightedLength',ceiling,'issuer','ai_result',
  'payloadFingerprint',r.quote->>'payloadFingerprint','modelFingerprint',r.model_fingerprint,
  'storageFingerprint',r.storage_fingerprint);
 select * into evidence from public.ai_accounting_evidence stored where stored.account_id=p_owner and stored.ref=result_ref;
 if found then
  if evidence.facts-'completedAt' is distinct from facts-'completedAt' then raise exception 'idempotency_conflict'; end if;
 else
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(result_ref,p_owner,'result',facts);
 end if;
 update public.ai_credit_requests set reply_text=artifact where id=r.id;
 if r.funding_kind='postmine_sponsored' then
  applied:=public.home_apply_sponsored_result(p_owner,(r.sponsor_binding->>'workspaceId')::uuid,r.sponsor_binding->>'xAccountId',
   (r.sponsor_binding->>'homeClaimId')::uuid,(r.sponsor_binding->>'homeOperationId')::uuid,r.sponsor_binding->>'slot',
   r.request_id::uuid,r.id,r.sponsor_binding->>'admissionReceiptId',r.storage_fingerprint,
   (r.sponsor_binding->>'slotRevision')::integer,result_ref);
 else
  perform private.billing_terminal(p_owner,r.request_id,true,result_ref);
 end if;
 select * into r from public.ai_credit_requests where id=r.id;
 return private.billing_request_result(r,'replay');
end $$;


create function private.billing_accept_composer_result(p_owner uuid,p_request text,p_ref text,p_artifact text) returns void
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; e public.ai_accounting_evidence; response jsonb; facts jsonb;
begin
 perform private.billing_refuse_sponsor(p_owner,p_request);
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_request;
 if not found then return; end if;
 perform private.billing_lock_owner(p_owner);
 select * into r from public.ai_credit_requests where id=r.id for update;
 if r.resource<>'ai' or btrim(coalesce(p_artifact,''))='' then raise exception 'result_commit_failed'; end if;
 facts:=jsonb_build_object('requestRecordId',r.id,'kind','ai_result','text',p_artifact,
  'resultFingerprint',encode(sha256(convert_to(p_artifact,'UTF8')),'hex'),
  'payloadFingerprint',r.quote->>'payloadFingerprint','issuer','composer_result','completedAt',clock_timestamp());
 select * into e from public.ai_accounting_evidence where ref=p_ref and account_id=p_owner;
 if found then
  if e.kind<>'result' or e.facts-'completedAt' is distinct from facts-'completedAt' then raise exception 'idempotency_conflict'; end if;
 else
  insert into public.ai_accounting_evidence(ref,account_id,kind,facts) values(p_ref,p_owner,'result',facts);
 end if;
 response:=private.billing_terminal(p_owner,p_request,true,p_ref);
 if response->>'status'<>'finalized' then raise exception 'result_commit_failed'; end if;
end $$;
create function private.billing_reject_composer_result(p_owner uuid,p_request text,p_reason text) returns void
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; ref text;
begin
 perform private.billing_refuse_sponsor(p_owner,p_request);
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_request;
 if not found then return; end if;
 perform private.billing_lock_owner(p_owner);
 select * into r from public.ai_credit_requests where id=r.id for update;
 if r.resource<>'ai' or p_reason not in ('provider_failed','validation_failed','result_uncommitted','user_cancelled') then raise exception 'evidence_mismatch'; end if;
 if r.status in ('finalized','released','revoked') then return; end if;
 ref:='composer-failure:'||r.id;
 insert into public.ai_accounting_evidence(ref,account_id,kind,facts)
  values(ref,p_owner,'no_send',jsonb_build_object('requestRecordId',r.id,'reason',p_reason,'issuer','composer_result')) on conflict do nothing;
 perform private.billing_terminal(p_owner,p_request,false,ref);
end $$;
create function public.billing_fail_ai(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare request public.ai_credit_requests;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 select * into request from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if not found then raise exception 'request_not_found'; end if;
 if request.router_start_id is distinct from (p_input->>'requestStartId')::uuid then raise exception 'evidence_mismatch'; end if;
 perform private.billing_reject_composer_result(p_owner,p_input->>'requestId',p_input->>'reason');
 return public.billing_read_request(p_owner,jsonb_build_object('requestId',p_input->>'requestId'));
end $$;
create function public.billing_start_request(p_owner uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare r public.ai_credit_requests; n timestamptz;
begin
 perform private.billing_refuse_sponsor(p_owner,p_input->>'requestId');
 perform private.billing_lock_owner(p_owner);
 perform private.billing_close_never_started_ai_locked(p_owner,p_input->>'requestId');
 select * into r from public.ai_credit_requests where account_id=p_owner and request_id=p_input->>'requestId' for update;
 if not found then raise exception 'request_not_found'; end if;
 if r.quote->>'payloadFingerprint' is distinct from p_input->>'payloadFingerprint' then raise exception 'idempotency_conflict'; end if;
 if r.dispatch_closed or r.status in ('finalized','released','revoked') then return jsonb_build_object('started',false,'disposition','terminal'); end if;
 if r.router_start_id is not null or r.status='unknown' then return jsonb_build_object('started',false,'disposition','already_started'); end if;
 n:=clock_timestamp();
 if r.lease_expires_at<=n then return jsonb_build_object('started',false,'disposition','context_lost'); end if;
 update public.ai_credit_requests set router_start_id=gen_random_uuid(),router_started_at=n where id=r.id returning * into r;
 return jsonb_build_object('started',true,'requestStartId',r.router_start_id);
end $$;
drop function public.claim_composer_generation_attempt(uuid,text,integer,uuid,timestamptz,integer);
create function public.claim_composer_generation_attempt(p_user_id uuid,p_request_id text,p_attempt_number integer,p_lease_token uuid,p_lease_ms integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare a public.composer_generation_attempts; turn_id uuid; turn_content text; replaced boolean:=false;
 latest integer; n timestamptz;
begin
 if btrim(p_request_id)='' or length(p_request_id)>128 then raise exception 'invalid_request_id'; end if;
 if p_attempt_number<=0 then raise exception 'invalid_attempt_number'; end if;
 if p_lease_ms<1000 or p_lease_ms>120000 then raise exception 'invalid_lease'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_user_id::text||':'||p_request_id,0));
 select turn.id,turn.content into turn_id,turn_content from public.project_chat_turns turn
  where turn.user_id=p_user_id and turn.idempotency_key=p_request_id and turn.role='assistant';
 if found then return jsonb_build_object('outcome','completed_replay','turn_id',turn_id,'turn_content',turn_content); end if;
 if not exists(select 1 from public.project_chat_turns turn where turn.user_id=p_user_id
  and turn.idempotency_key=p_request_id and turn.role='user') then raise exception 'user_turn_not_claimed'; end if;
 select attempt.* into a from public.composer_generation_attempts attempt where attempt.user_id=p_user_id
  and attempt.request_id=p_request_id and attempt.status='active' order by attempt.attempt_number desc limit 1 for update;
 n:=clock_timestamp();
 if found then
  if a.lease_expires_at>n then return jsonb_build_object('outcome','active_duplicate'); end if;
  if a.attempt_number=p_attempt_number then
   update public.composer_generation_attempts set lease_token=p_lease_token,
    lease_expires_at=n+make_interval(secs=>p_lease_ms::double precision/1000),updated_at=n
    where user_id=p_user_id and request_id=p_request_id and attempt_number=p_attempt_number
     and status='active' and lease_token=a.lease_token;
   if not found then raise exception 'attempt_takeover_lost'; end if;
   return jsonb_build_object('outcome','stale_takeover');
  end if;
  if p_attempt_number<a.attempt_number then return jsonb_build_object('outcome','terminal_duplicate'); end if;
  update public.composer_generation_attempts set status='failed',updated_at=n
   where user_id=p_user_id and request_id=p_request_id and attempt_number=a.attempt_number
    and status='active' and lease_token=a.lease_token;
  if not found then raise exception 'attempt_takeover_lost'; end if;
  replaced:=true;
 end if;
 select attempt.* into a from public.composer_generation_attempts attempt where attempt.user_id=p_user_id
  and attempt.request_id=p_request_id and attempt.attempt_number=p_attempt_number;
 if found then return jsonb_build_object('outcome','terminal_duplicate'); end if;
 select max(attempt.attempt_number) into latest from public.composer_generation_attempts attempt
  where attempt.user_id=p_user_id and attempt.request_id=p_request_id;
 if latest is not null and p_attempt_number<=latest then return jsonb_build_object('outcome','terminal_duplicate'); end if;
 insert into public.composer_generation_attempts(user_id,request_id,attempt_number,status,lease_token,lease_expires_at,created_at,updated_at)
  values(p_user_id,p_request_id,p_attempt_number,'active',p_lease_token,n+make_interval(secs=>p_lease_ms::double precision/1000),n,n);
 return jsonb_build_object('outcome',case when replaced then 'stale_takeover' else 'allowed' end);
end $$;

create or replace function private.record_composer_batch_provider_calls(p_user_id uuid,p_request_id text,p_attempt integer,p_calls jsonb,p_contributes boolean) returns void
language plpgsql security definer set search_path='' as $$
declare item jsonb;
begin
 if p_calls is null then return; end if;
 for item in select value from jsonb_array_elements(p_calls) loop
  perform public.billing_record_provider_call(p_user_id,item||jsonb_build_object('accountId',p_user_id,'requestId',p_request_id,'attempt',p_attempt,
   'contributes',p_contributes and coalesce((item->>'contribution')::boolean,false),
   'outcome',case when item->>'outcome'='failed' then 'failed' when p_contributes then item->>'outcome' else 'rejected' end,'modelFingerprint',null));
 end loop;
end $$;

drop function public.claim_composer_chat_turn(uuid,uuid,uuid,uuid,text,text,jsonb,text,boolean,uuid,timestamptz,timestamptz);
create function public.claim_composer_chat_turn(p_user_id uuid,p_project_id uuid,p_workspace_id uuid,p_conversation_id uuid,p_content text,p_source_text text,p_attachments jsonb,p_idempotency_key text,p_action_quote jsonb,p_lease_expires_at timestamptz)
returns jsonb language plpgsql security definer set search_path='' as $function$
declare
  v_turn_id uuid;
  v_attachment jsonb;
  v_ordinal integer;
  v_source_revision integer;
  v_has_post boolean;
  v_opportunities integer;
  v_duplicate boolean;
  v_reservation jsonb := null; v_now timestamptz;
begin
  perform private.billing_refuse_sponsor(p_user_id,p_idempotency_key);
  if p_action_quote is not null then perform private.billing_lock_owner(p_user_id);
  else perform pg_advisory_xact_lock(hashtextextended(p_user_id::text,0)); end if;
  v_now:=clock_timestamp();
  if btrim(coalesce(p_idempotency_key, '')) = '' or length(p_idempotency_key) > 128 then
    raise exception 'invalid_idempotency_key';
  end if;
  if p_attachments is null or jsonb_typeof(p_attachments) <> 'array' then
    raise exception 'invalid_attachments';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(p_attachments) attachment
    group by attachment->>'kind', attachment->>'ref'
    having count(*) > 1
  ) then
    raise exception 'invalid_attachment';
  end if;
  if (p_action_quote is null)<>(p_lease_expires_at is null) then raise exception 'invalid_credit_boundary'; end if;
  perform 1
  from public.projects p
  join public.workspace_members wm on wm.workspace_id = p.workspace_id
  where p.id = p_project_id
    and p.workspace_id = p_workspace_id
    and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  perform public.ensure_composer_conversation(p_user_id, p_workspace_id, p_project_id, p_conversation_id);
  if exists (select 1 from public.composer_conversations c where c.id = p_conversation_id
    and p_idempotency_key = any(c.retired_first_request_ids)) then
    raise exception 'draft_identity_changed';
  end if;
  if exists (select 1 from public.composer_conversations c where c.id = p_conversation_id
    and c.promoted_at is null and c.first_request_id::text <> p_idempotency_key) then
    update public.composer_conversations c
    set retired_first_request_ids = array_append(c.retired_first_request_ids, c.first_request_id::text),
      first_request_id = p_idempotency_key::uuid,
      input_state = c.input_state || jsonb_build_object('requestId', p_idempotency_key),
      input_revision = c.input_revision + 1, updated_at = v_now
    where c.id = p_conversation_id and c.user_id = p_user_id and c.project_id = p_project_id
      and c.workspace_id = p_workspace_id and c.promoted_at is null
      and exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
        and t.conversation_id = p_conversation_id and t.idempotency_key = c.first_request_id::text and t.role = 'user')
      and not exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
        and t.conversation_id = p_conversation_id and t.role = 'assistant')
      and exists (select 1 from public.composer_generation_attempts a where a.user_id = p_user_id
        and a.request_id = c.first_request_id::text and a.status in ('failed', 'cancelled'))
      and not exists (select 1 from public.composer_generation_attempts a where a.user_id = p_user_id
        and a.request_id = c.first_request_id::text and a.status = 'active');
    if not found then raise exception 'draft_identity_changed'; end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
  if exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
    and t.idempotency_key = p_idempotency_key
    and (t.project_id <> p_project_id or t.workspace_id <> p_workspace_id or t.conversation_id <> p_conversation_id)) then
    raise exception 'conversation_not_found';
  end if;
  select exists (
    select 1
    from public.project_chat_turns t
    where t.user_id = p_user_id
      and t.idempotency_key = p_idempotency_key
      and t.role = 'user'
  ) into v_duplicate;

  if not v_duplicate then
    select
      coalesce(bool_or(kind in ('donor_post', 'own_draft', 'own_post', 'bookmark')), false),
      count(distinct ref) filter (where kind = 'opportunity')
    into v_has_post, v_opportunities
    from (
      select a.kind, a.ref
      from public.composer_turn_attachments a
      join public.project_chat_turns t on t.id = a.turn_id
      where t.workspace_id = p_workspace_id
        and t.project_id = p_project_id
        and t.user_id = p_user_id
        and t.conversation_id = p_conversation_id
      union
      select attachment->>'kind', attachment->>'ref'
      from jsonb_array_elements(p_attachments) attachment
    ) composition;
    if (v_has_post and coalesce(v_opportunities, 0) > 0) or coalesce(v_opportunities, 0) > 1 then
      raise exception 'attachment_conflict';
    end if;

    for v_attachment, v_ordinal in
      select value, (ordinality - 1)::integer
      from jsonb_array_elements(p_attachments) with ordinality
    loop
      if jsonb_typeof(v_attachment) <> 'object'
        or (
          case when v_attachment->>'kind' = 'own_post'
            then (select count(*) from jsonb_object_keys(v_attachment)) not between 2 and 3
              or ((select count(*) from jsonb_object_keys(v_attachment)) = 3 and not v_attachment ? 'sourceRevision')
              or (v_attachment ? 'sourceRevision' and jsonb_typeof(v_attachment->'sourceRevision') <> 'number')
            else (select count(*) from jsonb_object_keys(v_attachment)) <> 2
          end
        )
        or v_attachment->>'kind' not in ('donor_post', 'fact', 'own_draft', 'own_post', 'opportunity', 'bookmark')
        or (v_attachment->>'kind' = 'donor_post' and coalesce(v_attachment->>'ref', '') !~ '^[0-9]{1,30}$')
        or (
          v_attachment->>'kind' in ('fact', 'own_draft', 'own_post', 'opportunity', 'bookmark')
          and coalesce(v_attachment->>'ref', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        )
      then
        raise exception 'invalid_attachment';
      end if;
      if v_attachment->>'kind' = 'fact' and not exists (
        select 1
        from public.project_facts f
        where f.id::text = v_attachment->>'ref'
          and f.project_id = p_project_id
          and f.workspace_id = p_workspace_id
          and f.status = 'active'
      ) then
        raise exception 'attachment_not_found';
      end if;
      if v_attachment->>'kind' = 'own_draft' and not exists (
        select 1
        from public.agents_feed f
        where f.id::text = v_attachment->>'ref'
          and f.project_id = p_project_id
          and f.workspace_id = p_workspace_id
          and f.type = 'post'
      ) then
        raise exception 'attachment_not_found';
      end if;
      v_source_revision := null;
      if v_attachment->>'kind' = 'own_post' then
        select coalesce(source.draft_revision, 0) into v_source_revision
        from public.posts source
        where source.id::text = v_attachment->>'ref'
          and source.author_id = p_user_id
          and source.project_id = p_project_id
          and source.workspace_id = p_workspace_id;
        if v_source_revision is null then raise exception 'attachment_not_found'; end if;
        if v_attachment ? 'sourceRevision'
          and (v_attachment->>'sourceRevision')::integer is distinct from v_source_revision
        then raise exception 'attachment_not_found'; end if;
      end if;
      if v_attachment->>'kind' = 'opportunity' and not exists (
        select 1
        from public.agents_feed f
        where f.id::text = v_attachment->>'ref'
          and f.project_id = p_project_id
          and f.workspace_id = p_workspace_id
          and f.type = 'opportunity'
      ) then
        raise exception 'attachment_not_found';
      end if;
      if v_attachment->>'kind' = 'bookmark' and not exists (
        select 1
        from public.x_bookmarks bookmark
        where bookmark.id::text = v_attachment->>'ref'
          and bookmark.workspace_id = p_workspace_id
          and bookmark.user_id = p_user_id
      ) then
        raise exception 'attachment_not_found';
      end if;
    end loop;
  end if;

  if p_action_quote is not null then
    v_reservation:=public.billing_reserve(p_user_id,jsonb_build_object('requestId',p_idempotency_key,'quote',p_action_quote,'leaseExpiresAt',p_lease_expires_at,'dispatchEvidenceRef',null));
  end if;
  if v_duplicate then
    return jsonb_build_object(
      'outcome', 'duplicate',
      'attachments', '[]'::jsonb,
      'reservation', v_reservation
    );
  end if;

  insert into public.project_chat_turns (
    project_id,
    workspace_id,
    user_id,
    conversation_id,
    pinned_card_id,
    role,
    content,
    source_text,
    idempotency_key
  ) values (
    p_project_id,
    p_workspace_id,
    p_user_id,
    p_conversation_id,
    null,
    'user',
    p_content,
    p_source_text,
    p_idempotency_key
  ) returning id into v_turn_id;

  for v_attachment, v_ordinal in
    select value, (ordinality - 1)::integer
    from jsonb_array_elements(p_attachments) with ordinality
  loop
    if v_attachment->>'kind' = 'own_post' then
      select coalesce(source.draft_revision, 0) into v_source_revision
      from public.posts source
      where source.id::text = v_attachment->>'ref'
        and source.author_id = p_user_id
        and source.project_id = p_project_id
        and source.workspace_id = p_workspace_id;
      if v_source_revision is null then raise exception 'attachment_not_found'; end if;
    else
      v_source_revision := null;
    end if;
    insert into public.composer_turn_attachments (
      turn_id,
      project_id,
      workspace_id,
      user_id,
      kind,
      ref,
      ordinal,
      source_revision
    ) values (
      v_turn_id,
      p_project_id,
      p_workspace_id,
      p_user_id,
      v_attachment->>'kind',
      v_attachment->>'ref',
      v_ordinal,
      v_source_revision
    );
  end loop;

  return jsonb_build_object(
    'outcome', 'allowed',
    'attachments', p_attachments,
    'reservation', v_reservation
  );
end;
$function$;;
drop function public.commit_composer_generation(uuid,uuid,uuid,uuid,text,integer,uuid,text,text,uuid,integer,text,text,timestamptz,integer,uuid[]);
create or replace function public.commit_composer_generation(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_request_id text,
  p_attempt_number integer,
  p_lease_token uuid,
  p_turn_content text,
  p_mode text,
  p_expected_draft_turn_id uuid,
  p_expected_revision integer,
  p_draft_content text,
  p_content_hash text,
  p_image_revision integer default null,
  p_image_ids uuid[] default null
) returns table(outcome text, turn_id uuid, revision integer, content text)
language plpgsql
security definer
set search_path=''
as $$
declare
  v_attempt public.composer_generation_attempts%rowtype;
  v_turn_id uuid;
  v_post_id uuid;
  v_post public.posts%rowtype;
  v_lineage_ids uuid[];
  v_legacy_post_ids uuid[];
  v_existing_content text;
  v_parent_revision integer;
  v_revision integer;
  v_image_id uuid;
  v_image_ordinal integer;
  v_image_revision integer;
  v_remaining_images jsonb;
  v_now timestamptz;
begin
  perform private.billing_refuse_sponsor(p_user_id,p_request_id);
  if exists(select 1 from public.ai_credit_requests where account_id=p_user_id and request_id=p_request_id) then perform private.billing_lock_owner(p_user_id); end if;
  v_now:=clock_timestamp();
  if btrim(coalesce(p_request_id, '')) = '' or length(p_request_id) > 128 then
    raise exception 'invalid_request_id';
  end if;
  if btrim(coalesce(p_turn_content, '')) = '' then raise exception 'empty_assistant_turn'; end if;
  if p_mode not in ('no_draft', 'create', 'update') then raise exception 'invalid_draft_mode'; end if;
  if p_mode = 'no_draft' and (
    p_expected_draft_turn_id is not null
    or p_expected_revision is not null
    or p_draft_content is not null
    or p_content_hash is not null
  ) then
    raise exception 'invalid_no_draft_boundary';
  end if;
  if p_mode = 'create' and (
    p_expected_draft_turn_id is not null
    or p_expected_revision <> -1
    or btrim(coalesce(p_draft_content, '')) = ''
    or p_content_hash !~ '^[0-9a-f]{64}$'
  ) then
    raise exception 'invalid_create_boundary';
  end if;
  if p_mode = 'update' and (
    p_expected_draft_turn_id is null
    or p_expected_revision is null
    or p_expected_revision < 0
    or btrim(coalesce(p_draft_content, '')) = ''
    or p_content_hash !~ '^[0-9a-f]{64}$'
  ) then
    raise exception 'invalid_update_boundary';
  end if;

  perform 1
  from public.projects p
  join public.workspace_members wm on wm.workspace_id = p.workspace_id
  where p.id = p_project_id
    and p.workspace_id = p_workspace_id
    and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  perform public.ensure_composer_conversation(p_user_id, p_workspace_id, p_project_id, p_conversation_id);
  if exists (select 1 from public.composer_conversations c where c.id = p_conversation_id
    and p_request_id = any(c.retired_first_request_ids)) then raise exception 'draft_identity_changed'; end if;
  if not exists (select 1 from public.project_chat_turns t where t.user_id = p_user_id
    and t.workspace_id = p_workspace_id and t.project_id = p_project_id and t.conversation_id = p_conversation_id
    and t.idempotency_key = p_request_id and t.role = 'user') then raise exception 'conversation_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 0));

  select t.id, t.content
  into v_turn_id, v_existing_content
  from public.project_chat_turns t
  where t.user_id = p_user_id
    and t.idempotency_key = p_request_id
    and t.role = 'assistant';
  if found then
    if not exists (select 1 from public.project_chat_turns t where t.id = v_turn_id
      and t.workspace_id = p_workspace_id and t.project_id = p_project_id and t.conversation_id = p_conversation_id) then
      raise exception 'conversation_not_found';
    end if;
    update public.composer_conversations c
    set promoted_at = v_now, committed_request_id = p_request_id, updated_at = v_now
    where c.id = p_conversation_id and c.user_id = p_user_id and c.project_id = p_project_id
      and c.workspace_id = p_workspace_id and c.promoted_at is null;
    return query
    select 'duplicate'::text, v_turn_id, t.draft_revision, v_existing_content
    from public.project_chat_turns t
    where t.id = v_turn_id;
    return;
  end if;

  select a.*
  into v_attempt
  from public.composer_generation_attempts a
  where a.user_id = p_user_id
    and a.request_id = p_request_id
    and a.attempt_number = p_attempt_number
  for update;
  if not found or v_attempt.status <> 'active' or v_attempt.lease_token <> p_lease_token then
    raise exception 'attempt_not_owned';
  end if;

  select c.image_revision into v_image_revision from public.composer_conversations c where c.id=p_conversation_id;
  if p_mode <> 'no_draft' and (p_image_ids is not null or exists(select 1 from public.post_image_refs where conversation_id=p_conversation_id))
    and v_image_revision is distinct from p_image_revision then raise exception 'image_snapshot_changed'; end if;
  if cardinality(p_image_ids)>4 or cardinality(p_image_ids)<>(select count(distinct i) from unnest(p_image_ids) i) then raise exception 'image_limit'; end if;

  if p_mode = 'create' then
    v_revision := 0;
  elsif p_mode = 'update' then
    select t.draft_revision
    into v_parent_revision
    from public.project_chat_turns t
    where t.id = p_expected_draft_turn_id
      and t.user_id = p_user_id
      and t.workspace_id = p_workspace_id
      and t.project_id = p_project_id
      and t.conversation_id = p_conversation_id
      and t.role = 'assistant'
    for update;
    if not found or v_parent_revision is distinct from p_expected_revision then
      raise exception 'draft_snapshot_changed';
    end if;
    v_revision := p_expected_revision + 1;
  else
    v_revision := null;
  end if;

  if p_mode = 'update' then
    select t.post_id into v_post_id from public.project_chat_turns t where t.id = p_expected_draft_turn_id;
    if v_post_id is null then
      with recursive lineage as (
        select t.id, t.draft_parent_turn_id from public.project_chat_turns t
        where t.id = p_expected_draft_turn_id and t.user_id = p_user_id
          and t.workspace_id = p_workspace_id and t.project_id = p_project_id
          and t.conversation_id = p_conversation_id and t.role = 'assistant'
        union
        select t.id, t.draft_parent_turn_id from public.project_chat_turns t
        join lineage l on t.id = l.draft_parent_turn_id
        where t.user_id = p_user_id and t.workspace_id = p_workspace_id
          and t.project_id = p_project_id and t.conversation_id = p_conversation_id
          and t.role = 'assistant'
      ) select array_agg(id) into v_lineage_ids from lineage;
      select array_agg(distinct p.id) into v_legacy_post_ids from public.posts p
      where p.author_id = p_user_id and p.workspace_id = p_workspace_id and p.project_id = p_project_id
        and (p.source_chat_turn_id = any(v_lineage_ids) or p.id in (
          select t.post_id from public.project_chat_turns t where t.id = any(v_lineage_ids)
        ));
      if coalesce(cardinality(v_legacy_post_ids), 0) > 1 then raise exception 'draft_snapshot_changed'; end if;
      v_post_id := v_legacy_post_ids[1];
      if v_post_id is null then
        insert into public.posts(workspace_id, project_id, author_id, conversation_id,
          source_chat_turn_id, source_text, content_hash, draft_revision)
        values(p_workspace_id, p_project_id, p_user_id, p_conversation_id,
          p_expected_draft_turn_id, p_draft_content, p_content_hash, p_expected_revision)
        returning id into v_post_id;
      else
        update public.posts p set conversation_id = p_conversation_id,
          source_chat_turn_id = p_expected_draft_turn_id, draft_revision = p_expected_revision
        where p.id = v_post_id and p.status = 'draft'
          and (p.conversation_id is null or p.conversation_id = p_conversation_id)
          and p.source_chat_turn_id = any(v_lineage_ids);
        if not found and not exists (
          select 1 from public.posts p where p.id = v_post_id
            and p.status in ('done', 'publishing')
            and (p.conversation_id is null or p.conversation_id = p_conversation_id)
            and p.source_chat_turn_id = p_expected_draft_turn_id
            and p.draft_revision = p_expected_revision
        ) then raise exception 'draft_snapshot_changed'; end if;
      end if;
      update public.project_chat_turns t set post_id = v_post_id
      where t.id = any(v_lineage_ids) and t.post_id is null;
    end if;
    select * into v_post from public.posts where id = v_post_id and author_id = p_user_id
      and workspace_id = p_workspace_id and project_id = p_project_id
      and (conversation_id = p_conversation_id or (conversation_id is null and id = any(v_legacy_post_ids))) for update;
    if not found or v_post.source_chat_turn_id is distinct from p_expected_draft_turn_id
      or v_post.draft_revision is distinct from p_expected_revision
      or v_post.status not in ('draft', 'done', 'publishing') then
      raise exception 'draft_snapshot_changed';
    end if;
    if v_post.status in ('done', 'publishing') then
      v_post_id := null;
    end if;
  end if;
  if p_mode = 'create' or (p_mode = 'update' and v_post_id is null) then
    insert into public.posts(workspace_id, project_id, author_id, conversation_id, source_text, content_hash, draft_revision)
      values(p_workspace_id, p_project_id, p_user_id, p_conversation_id, p_draft_content, p_content_hash, v_revision)
      returning id into v_post_id;
  end if;

  insert into public.project_chat_turns (
    project_id,
    workspace_id,
    user_id,
    conversation_id,
    pinned_card_id,
    role,
    content,
    source_text,
    idempotency_key,
    draft_revision,
    draft_parent_turn_id,
    draft_content_hash,
    post_id
  ) values (
    p_project_id,
    p_workspace_id,
    p_user_id,
    p_conversation_id,
    null,
    'assistant',
    p_turn_content,
    null,
    p_request_id,
    v_revision,
    case when p_mode = 'update' then p_expected_draft_turn_id else null end,
    p_content_hash,
    v_post_id
  ) returning id into v_turn_id;

  if v_post_id is not null then
    if p_mode='update' and v_post.id is not null and v_post.id<>v_post_id then
      insert into public.post_image_refs(asset_id,post_id,ordinal,alt)
        select asset_id,v_post_id,ordinal,alt from public.post_image_refs where post_id=v_post.id order by ordinal;
    end if;
    select count(*) into v_image_ordinal from public.post_image_refs where post_id=v_post_id;
    for v_image_id in select r.asset_id from public.post_image_refs r
      where r.conversation_id=p_conversation_id and (p_mode='create' or r.asset_id=any(p_image_ids)) order by r.ordinal loop
      perform 1 from public.post_image_assets a where a.id=v_image_id and a.user_id=p_user_id
        and a.workspace_id=p_workspace_id and a.project_id=p_project_id and a.state<>'cancelled' for update;
      if not found then raise exception 'image_not_found'; end if;
      if p_mode='update' and not exists(select 1 from public.post_image_assets where id=v_image_id and state='ready') then raise exception 'image_not_ready'; end if;
      if not exists(select 1 from public.post_image_refs where post_id=v_post_id and asset_id=v_image_id) then
        if v_image_ordinal>=4 then raise exception 'image_limit'; end if;
        insert into public.post_image_refs(asset_id,post_id,ordinal,alt)
          select asset_id,v_post_id,v_image_ordinal,alt from public.post_image_refs where conversation_id=p_conversation_id and asset_id=v_image_id;
        v_image_ordinal:=v_image_ordinal+1;
      end if;
      delete from public.post_image_refs where conversation_id=p_conversation_id and asset_id=v_image_id;
    end loop;
    select jsonb_agg(jsonb_build_object('assetId',asset_id,'alt',alt) order by ordinal) into v_remaining_images
      from public.post_image_refs where conversation_id=p_conversation_id;
    if v_remaining_images is not null then
      delete from public.post_image_refs where conversation_id=p_conversation_id;
      insert into public.post_image_refs(asset_id,conversation_id,ordinal,alt)
        select (item->>'assetId')::uuid,p_conversation_id,(position-1)::integer,item->>'alt'
          from jsonb_array_elements(v_remaining_images) with ordinality as remaining(item,position);
    end if;
    if exists(select 1 from unnest(p_image_ids) i where not exists(select 1 from public.post_image_refs r where r.post_id=v_post_id and r.asset_id=i)) then raise exception 'image_not_found'; end if;
    update public.posts set media_revision=media_revision+1 where id=v_post_id;
    update public.composer_conversations set image_revision=image_revision+1 where id=p_conversation_id;
    update public.posts set source_chat_turn_id = v_turn_id, source_text = p_draft_content,
      content_hash = p_content_hash, draft_revision = v_revision, updated_at = v_now where id = v_post_id;
  end if;
  update public.composer_conversations c set promoted_at = coalesce(promoted_at, v_now), updated_at = v_now, committed_request_id = p_request_id,
    input_state = input_state || jsonb_build_object(
      'draft', case when btrim(coalesce(input_state->>'draft', '')) = (
        select t.content from public.project_chat_turns t where t.user_id = p_user_id
          and t.idempotency_key = p_request_id and t.role = 'user'
      ) then '' else coalesce(input_state->>'draft', '') end,
      'pendingAttachments', coalesce((select jsonb_agg(a) from jsonb_array_elements(coalesce(input_state->'pendingAttachments', '[]')) a
        where not exists (select 1 from public.composer_turn_attachments sent join public.project_chat_turns t on t.id = sent.turn_id
          where t.user_id = p_user_id and t.idempotency_key = p_request_id and t.role = 'user'
            and sent.kind = a->>'kind' and sent.ref = a->>'ref')), '[]'::jsonb),
      'requestId', null,
      'selectedPost', case when v_post_id is null then input_state->'selectedPost'
        else jsonb_build_object('postId', v_post_id, 'revision', v_revision) end),
    input_revision = input_revision + 1
    where c.id = p_conversation_id and c.user_id = p_user_id
      and c.workspace_id = p_workspace_id and c.project_id = p_project_id;

  update public.composer_generation_attempts
  set status = 'completed', assistant_turn_id = v_turn_id, updated_at = v_now
  where user_id = p_user_id
    and request_id = p_request_id
    and attempt_number = p_attempt_number
    and status = 'active'
    and lease_token = p_lease_token;
  if not found then raise exception 'attempt_completion_lost'; end if;

  if p_mode='no_draft' then
    perform private.billing_reject_composer_result(p_user_id,p_request_id,'result_uncommitted');
  else
    perform private.billing_accept_composer_result(p_user_id,p_request_id,'composer-turn:'||v_turn_id,p_turn_content);
  end if;
  return query
  select
    case when p_mode = 'update' then 'updated'::text else 'recorded'::text end,
    v_turn_id,
    v_revision,
    p_draft_content;
end;
$$;
drop function public.commit_composer_batch_generation(uuid,uuid,uuid,uuid,uuid,text,integer,uuid,text,jsonb,timestamptz,jsonb);
create or replace function public.commit_composer_batch_generation(
  p_user_id uuid,
  p_workspace_id uuid,
  p_project_id uuid,
  p_conversation_id uuid,
  p_collection_id uuid,
  p_request_id text,
  p_attempt_number integer,
  p_lease_token uuid,
  p_turn_content text,
  p_slots jsonb,
  p_provider_calls jsonb default null
) returns table(
  outcome text,
  turn_id uuid,
  slot_id uuid,
  slot_outcome text,
  generation_status text,
  post_id uuid
)
language plpgsql
security definer
set search_path=''
as $$
declare
  v_initial boolean := p_turn_content is not null;
  v_turn_id uuid;
  v_replay boolean := false;
  v_attempt public.composer_generation_attempts%rowtype;
  v_entry jsonb;
  v_slot public.composer_batch_slots%rowtype;
  v_status text;
  v_content text;
  v_hash text;
  v_post_id uuid;
  v_ready integer := 0;
  v_completion record;
  v_rejected boolean;
  v_image jsonb;
  v_asset public.post_image_assets%rowtype;
  v_image_ordinal integer;
  v_now timestamptz;
begin
  perform private.billing_refuse_sponsor(p_user_id,p_request_id);
  if exists(select 1 from public.ai_credit_requests where account_id=p_user_id and request_id=p_request_id) then perform private.billing_lock_owner(p_user_id); end if;
  v_now:=clock_timestamp();
  if btrim(coalesce(p_request_id, '')) = '' or length(p_request_id) > 128 then
    raise exception 'invalid_request_id';
  end if;
  if v_initial and btrim(p_turn_content) = '' then raise exception 'empty_assistant_turn'; end if;
  if p_attempt_number is null or p_attempt_number <= 0 then raise exception 'invalid_attempt'; end if;
  if p_slots is null or jsonb_typeof(p_slots) <> 'array' or jsonb_array_length(p_slots) < 1
    or jsonb_array_length(p_slots) > 20
  then raise exception 'invalid_slots'; end if;
  if not v_initial and jsonb_array_length(p_slots) <> 1 then raise exception 'invalid_slots'; end if;
  if p_provider_calls is not null and jsonb_typeof(p_provider_calls) <> 'array' then
    raise exception 'invalid_provider_calls';
  end if;

  perform 1 from public.projects p
    join public.workspace_members wm on wm.workspace_id = p.workspace_id
    where p.id = p_project_id and p.workspace_id = p_workspace_id and wm.user_id = p_user_id;
  if not found then raise exception 'project_not_found'; end if;

  if not exists (
    select 1 from public.composer_batch_collections c
    where c.id = p_collection_id and c.user_id = p_user_id
      and c.workspace_id = p_workspace_id and c.project_id = p_project_id
      and c.conversation_id = p_conversation_id
  ) then raise exception 'collection_not_found'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_request_id, 0));

  if v_initial then
    select t.id into v_turn_id from public.project_chat_turns t
      where t.user_id = p_user_id and t.idempotency_key = p_request_id and t.role = 'assistant';
    if found then
      if not exists (
        select 1 from public.project_chat_turns t where t.id = v_turn_id
          and t.workspace_id = p_workspace_id and t.project_id = p_project_id
          and t.conversation_id = p_conversation_id
      ) then raise exception 'conversation_not_found'; end if;
      v_replay := true;
    end if;
  end if;

  if not v_replay then
    if v_initial and not exists (
      select 1 from public.project_chat_turns t where t.user_id = p_user_id
        and t.workspace_id = p_workspace_id and t.project_id = p_project_id
        and t.conversation_id = p_conversation_id
        and t.idempotency_key = p_request_id and t.role = 'user'
    ) then raise exception 'conversation_not_found'; end if;

    if v_initial then
      select a.* into v_attempt from public.composer_generation_attempts a
        where a.user_id = p_user_id and a.request_id = p_request_id
          and a.attempt_number = p_attempt_number
        for update;
      if not found or v_attempt.status <> 'active' or v_attempt.lease_token <> p_lease_token then
        raise exception 'attempt_not_owned';
      end if;

      insert into public.project_chat_turns (
        project_id, workspace_id, user_id, conversation_id, pinned_card_id, role, content,
        source_text, idempotency_key, draft_revision, draft_parent_turn_id, draft_content_hash, post_id
      ) values (
        p_project_id, p_workspace_id, p_user_id, p_conversation_id, null, 'assistant', p_turn_content,
        null, p_request_id, null, null, null, null
      ) returning id into v_turn_id;
    end if;
  end if;

  for v_entry in select value from jsonb_array_elements(p_slots) loop
    v_status := v_entry->>'status';
    if v_status not in ('ready', 'failed') then raise exception 'invalid_slots'; end if;
    v_content := v_entry->>'content';
    v_hash := v_entry->>'contentHash';
    if v_status = 'ready' and (btrim(coalesce(v_content, '')) = '' or coalesce(v_hash, '') !~ '^[0-9a-f]{64}$') then
      raise exception 'invalid_slots';
    end if;
    if v_status = 'failed' and (v_content is not null or v_hash is not null) then
      raise exception 'invalid_slots';
    end if;

    select s.* into v_slot from public.composer_batch_slots s
      where s.id = (v_entry->>'slotId')::uuid and s.collection_id = p_collection_id
        and s.user_id = p_user_id and s.workspace_id = p_workspace_id and s.project_id = p_project_id
      for update;
    if not found then raise exception 'batch_slot_not_found'; end if;

    if not v_initial and (
      v_slot.generation_lease_token is distinct from p_lease_token
      or v_slot.generation_lease_expires_at is null
      or v_slot.generation_lease_expires_at <= v_now
    ) then
      perform private.record_composer_batch_provider_calls(
        p_user_id, p_request_id, p_attempt_number, p_provider_calls, false
      );
      perform private.billing_reject_composer_result(p_user_id,p_request_id,'result_uncommitted');
      outcome := 'rejected';
      turn_id := null;
      slot_id := v_slot.id;
      slot_outcome := 'not_owned';
      generation_status := v_slot.generation_status;
      post_id := v_slot.post_id;
      return next;
      return;
    end if;

    if v_replay or v_slot.generation_status in ('ready', 'skipped') then
      if v_slot.generation_status = 'ready' then v_ready := v_ready + 1; end if;
      outcome := 'duplicate';
      turn_id := v_turn_id;
      slot_id := v_slot.id;
      slot_outcome := 'duplicate';
      generation_status := v_slot.generation_status;
      post_id := v_slot.post_id;
      return next;
      continue;
    end if;

    if v_slot.generation_status <> 'writing'
      or v_slot.generation_lease_token is distinct from p_lease_token
      or v_slot.generation_lease_expires_at is null
      or v_slot.generation_lease_expires_at <= v_now
    then raise exception 'batch_slot_not_owned'; end if;

    v_rejected := false;
    if v_status = 'ready' then
      begin
        insert into public.posts(
          workspace_id, project_id, author_id, conversation_id,
          source_text, content_hash, draft_revision
        ) values (
          p_workspace_id, p_project_id, p_user_id, p_conversation_id,
          v_content, v_hash, 0
        ) returning id into v_post_id;
        if jsonb_typeof(coalesce(v_entry->'images', '[]'::jsonb)) <> 'array'
          or jsonb_array_length(coalesce(v_entry->'images', '[]'::jsonb)) > 4 then
          raise exception 'image_limit';
        end if;
        v_image_ordinal := 0;
        for v_image in select value from jsonb_array_elements(coalesce(v_entry->'images', '[]'::jsonb)) loop
          select a.* into v_asset from public.post_image_assets a
            where a.id = (v_image->>'assetId')::uuid and a.user_id = p_user_id
              and a.workspace_id = p_workspace_id and a.project_id = p_project_id
              and a.conversation_id = p_conversation_id for update;
          if not found or v_asset.state <> 'ready' then raise exception 'image_not_ready'; end if;
          if exists(select 1 from public.post_image_refs r where r.asset_id = v_asset.id) then
            raise exception 'image_referenced';
          end if;
          insert into public.post_image_refs(asset_id, post_id, ordinal, alt)
            values(v_asset.id, v_post_id, v_image_ordinal, coalesce(v_image->>'alt', ''));
          v_image_ordinal := v_image_ordinal + 1;
        end loop;
        if v_image_ordinal > 0 then
          update public.posts set media_revision = 1 where id = v_post_id;
        end if;
        select * into v_completion from public.record_composer_batch_completion(
          p_user_id, p_workspace_id, p_project_id, p_collection_id, v_slot.id, 'ready', v_post_id
        );
      exception when others then
        v_rejected := true;
      end;
    end if;

    if v_status = 'failed' or v_rejected then
      select * into v_completion from public.record_composer_batch_completion(
        p_user_id, p_workspace_id, p_project_id, p_collection_id, v_slot.id, 'failed', null
      );
    end if;

    update public.composer_batch_slots as s
      set generation_lease_token = null, generation_lease_expires_at = null
      where s.id = v_slot.id;

    if v_completion.generation_status = 'ready' then v_ready := v_ready + 1; end if;

    outcome := case when v_initial then 'recorded' else 'updated' end;
    turn_id := v_turn_id;
    slot_id := v_completion.slot_id;
    slot_outcome := case when v_rejected then 'rejected' else v_completion.outcome end;
    generation_status := v_completion.generation_status;
    post_id := v_completion.post_id;
    return next;
  end loop;

  if v_ready = 0 then raise exception 'batch_no_delivered_slot'; end if;

  if v_replay then return; end if;

  if not v_initial then
    perform private.record_composer_batch_provider_calls(
      p_user_id, p_request_id, p_attempt_number, p_provider_calls, true
    );
    perform private.billing_accept_composer_result(p_user_id,p_request_id,'composer-slot:'||(p_slots->0->>'slotId')||':'||p_request_id,p_slots::text);
    return;
  end if;
  update public.composer_conversations c
    set promoted_at = coalesce(c.promoted_at, v_now),
      committed_request_id = p_request_id,
      updated_at = v_now
    where c.id = p_conversation_id and c.user_id = p_user_id
      and c.workspace_id = p_workspace_id and c.project_id = p_project_id;

  update public.composer_generation_attempts
    set status = 'completed', assistant_turn_id = v_turn_id, updated_at = v_now
    where user_id = p_user_id and request_id = p_request_id
      and attempt_number = p_attempt_number and status = 'active'
      and lease_token = p_lease_token;
  if not found then raise exception 'attempt_completion_lost'; end if;
  perform private.billing_accept_composer_result(p_user_id,p_request_id,'composer-turn:'||v_turn_id,p_turn_content);
  return;
end;
$$;

do $$
declare item record;
begin
 for item in select p.oid::regprocedure as signature from pg_proc p
  join pg_namespace namespace on namespace.oid=p.pronamespace
  where (namespace.nspname='public' and p.proname in (
    'ai_apply_entitlement_event','ai_apply_policy_bonus','ai_reserve_credits',
    'ai_extend_reservation','ai_record_provider_call','ai_finalize_credits',
    'ai_release_reservation','ai_reconcile_expired_reservation',
    'ai_reserve_feeds_reply','ai_commit_feeds_reply','ai_reserve_find_credits',
    'ai_extend_find_reservation','ai_reconcile_find_reservation',
    'claim_initial_opportunity_find_run','claim_manual_opportunity_find_run','complete_opportunity_find_run',
    'read_find_refresh_availability','begin_find_refresh_operation'))
   or (namespace.nspname='private' and p.proname in (
    'ai_release_credits','ai_finalize_credits','ai_reconciliation_candidates','ai_reconciliation_after_periods',
    'assert_find_entitlement','reconcile_find_refresh_basket','release_find_cost_request',
    'finish_find_cost_request','complete_find_refresh_operation'))
  order by namespace.nspname,p.proname,p.oid
 loop
  execute format('revoke all on function %s from public,anon,authenticated,service_role',item.signature);
  execute format('drop function %s',item.signature);
 end loop;
end $$;

drop function public.ai_credit_operator_operation(text,jsonb,boolean,text,text,text,text,timestamptz);
drop function public.ai_credit_operator_inspect(uuid,text,timestamptz);
drop function private.ai_credit_operator_preview(text,jsonb,timestamptz);
drop trigger if exists ai_credit_request_usage_incident_release on public.ai_credit_requests;
drop function private.ai_release_usage_incident_reservation();

create or replace function private.ai_operator_period_json(p_period public.ai_budget_periods)
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('periodId',p_period.id,'accountId',p_period.account_id,
  'tier',p_period.tier,'status',p_period.status,'resource',p_period.resource,
  'sourceKind',p_period.source_kind,'evidenceRef',p_period.evidence_ref,
  'baseGrantId',p_period.base_grant_id,'retiredAt',p_period.retired_at,
  'revokedAt',p_period.revoked_at,'refundHoldId',p_period.refund_hold_id,
  'policyVersion',(select version from public.ai_budget_policies where id=p_period.policy_id),
  'grantUnits',p_period.grant_units::text,'bonusUnits',p_period.bonus_units::text,
  'reservedUnits',p_period.reserved_units::text,'spentUnits',p_period.spent_units::text,
  'expiredUnits',p_period.expired_units::text,
  'spendableUnits',case when private.billing_live(p_period,clock_timestamp())
    then private.ai_period_available(p_period)::text else '0' end);
$$;

create function private.ai_credit_operator_preview(p_operation text,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare g public.ai_budget_periods; projected public.ai_budget_periods; r public.ai_credit_requests;
 e public.ai_accounting_evidence; candidate jsonb; ids uuid[]:='{}'; targets uuid[]:='{}';
 before_rows jsonb:='[]'; after_rows jsonb:='[]'; candidates jsonb:='[]'; details jsonb:='{}';
 units bigint; delta numeric:=0; charged bigint; released bigint; n timestamptz:=clock_timestamp();
 selected_resource text:=p_payload->>'resource'; account uuid; target_id uuid; result jsonb; evidence_count integer;
begin
 if p_operation is null or p_operation not in ('grant-account','grant-tier','negative-adjustment','reconcile')
  or jsonb_typeof(p_payload) is distinct from 'object' then raise exception 'ai_credit_invalid_operation'; end if;
 if p_operation='reconcile' then
  if nullif(p_payload->>'requestId','') is not null and nullif(p_payload->>'accountId','') is null
   then raise exception 'ai_credit_reconciliation_account_required'; end if;
  if nullif(p_payload->>'requestId','') is not null and not exists(select 1 from public.ai_credit_requests request
    where request.account_id=(p_payload->>'accountId')::uuid and request.request_id=p_payload->>'requestId')
   then raise exception 'request_not_found'; end if;
  for r in select * from public.ai_credit_requests request
   where (nullif(p_payload->>'accountId','') is null or request.account_id=(p_payload->>'accountId')::uuid)
    and (nullif(p_payload->>'requestId','') is null or request.request_id=p_payload->>'requestId')
    and request.status in ('reserved','unknown') order by request.account_id,request.id loop
   perform private.billing_refuse_sponsor(r.account_id,r.request_id);
   select count(*) into evidence_count from public.ai_accounting_evidence proof
    where proof.account_id=r.account_id and proof.kind in ('result','no_send')
     and proof.facts->>'requestRecordId'=r.id::text;
   if evidence_count>1 then raise exception 'evidence_mismatch'; end if;
   select * into e from public.ai_accounting_evidence proof
    where proof.account_id=r.account_id and proof.kind in ('result','no_send')
     and proof.facts->>'requestRecordId'=r.id::text;
   candidate:=jsonb_build_object('accountId',r.account_id,'requestId',r.request_id,
    'requestRecordId',r.id,'evidenceRef',e.ref,
    'disposition',case when e.kind='result' then 'finalize' when e.kind='no_send' then 'release' else 'pending' end,
    'chargeUnits',case when e.kind='result' then r.reserved_units::text else '0' end,
    'binding',jsonb_build_array(r.status,r.funding_kind,r.resource,r.quote,r.router_start_id,r.dispatch_closed,r.result_ref));
   candidates:=candidates||jsonb_build_array(candidate);
   select coalesce(array_agg(a.grant_id order by a.grant_id),'{}'::uuid[]) into targets
    from public.ai_resource_allocations a where a.request_record_id=r.id;
   if cardinality(targets)=0 and r.funding_kind='user_metered' then targets:=array[r.period_id]; end if;
   ids:=ids||targets;
  end loop;
  select coalesce(array_agg(distinct id order by id),'{}'::uuid[]) into ids from unnest(ids) id;
  for g in select * from public.ai_budget_periods source where source.id=any(ids) order by source.id loop
   projected:=g;
   select coalesce(sum(allocation.units) filter(where c->>'disposition'='finalize'),0)::bigint,
     coalesce(sum(allocation.units) filter(where c->>'disposition'='release'),0)::bigint into charged,released
    from jsonb_array_elements(candidates) c
    join public.ai_credit_requests request on request.id=(c->>'requestRecordId')::uuid
    cross join lateral (
      select a.units from public.ai_resource_allocations a where a.request_record_id=request.id and a.grant_id=g.id
      union all select request.reserved_units where request.period_id=g.id
       and not exists(select 1 from public.ai_resource_allocations a where a.request_record_id=request.id)
    ) allocation;
   projected.reserved_units:=g.reserved_units-charged-released;
   projected.spent_units:=private.ai_checked_add(g.spent_units,charged);
   if not private.billing_live(g,n) then projected.expired_units:=private.ai_checked_add(g.expired_units,released); end if;
   if projected.reserved_units<0 then raise exception 'reconciliation_required'; end if;
   before_rows:=before_rows||jsonb_build_array(private.ai_operator_period_json(g));
   after_rows:=after_rows||jsonb_build_array(private.ai_operator_period_json(projected));
  end loop;
  details:=jsonb_build_object('candidates',candidates);
 else
  if coalesce(selected_resource,'') not in ('ai','publishing','api_reply')
   or coalesce(p_payload->>'units','') !~ '^[1-9][0-9]*$' then raise exception 'invalid_units'; end if;
  units:=(p_payload->>'units')::bigint;
  if p_operation='grant-tier' then
   if coalesce(p_payload->>'tier','') not in ('guest','free','pro','advanced') then raise exception 'policy_unresolved'; end if;
   select coalesce(array_agg(chosen.id order by chosen.id),'{}'::uuid[]) into ids from (
    select distinct on (source.account_id) source.id from public.ai_budget_periods source
     where source.tier=p_payload->>'tier' and source.resource=selected_resource and private.billing_live(source,n)
     order by source.account_id,source.starts_at desc,source.id
   ) chosen;
  else
   account:=(p_payload->>'accountId')::uuid;
   select source.id into target_id from public.ai_budget_periods source
    where source.account_id=account and source.resource=selected_resource and private.billing_live(source,n)
    order by case when source.tier in ('pro','advanced') then 0 else 1 end,source.starts_at desc,source.id limit 1;
   if not found then raise exception 'ai_credit_active_period_not_found'; end if;
   ids:=array[target_id];
  end if;
  for g in select * from public.ai_budget_periods source where source.id=any(ids) order by source.id loop
   projected:=g;
   if p_operation='negative-adjustment' then
    if private.ai_period_available(g)<units then raise exception 'insufficient_balance'; end if;
    projected.expired_units:=private.ai_checked_add(g.expired_units,units); delta:=delta-units;
   else
    projected.bonus_units:=private.ai_checked_add(g.bonus_units,units); delta:=delta+units;
   end if;
   before_rows:=before_rows||jsonb_build_array(private.ai_operator_period_json(g));
   after_rows:=after_rows||jsonb_build_array(private.ai_operator_period_json(projected));
  end loop;
  details:=jsonb_build_object('resource',selected_resource);
 end if;
 if delta>9223372036854775807::numeric or delta<(-9223372036854775808)::numeric then raise exception 'overflow'; end if;
 result:=jsonb_build_object('outcome','preview','operation',p_operation,'actionId',null,'deltaUnits',delta::bigint::text,
  'affectedPeriodIds',to_jsonb(ids),'affectedCount',cardinality(ids),'before',before_rows,'after',after_rows,'details',details);
 return result||jsonb_build_object('previewToken',encode(sha256(convert_to(
  jsonb_build_object('operation',p_operation,'input',p_payload,'plan',result)::text,'UTF8')),'hex'));
end $$;

create function public.ai_credit_operator_operation(p_operation text,p_payload jsonb,p_apply boolean,
 p_preview_token text,p_idempotency_key text,p_actor text,p_reason text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare plan jsonb; existing public.ai_credit_operator_actions; action_id uuid:=gen_random_uuid();
 result jsonb; g public.ai_budget_periods; account uuid; candidate jsonb; units bigint;
begin
 if p_operation is null or p_operation not in ('grant-account','grant-tier','negative-adjustment','reconcile')
  then raise exception 'ai_credit_invalid_operation'; end if;
 if p_apply is null then raise exception 'ai_credit_apply_flag_required'; end if;
 if not p_apply then
  if p_preview_token is not null or p_idempotency_key is not null or p_actor is not null or p_reason is not null
   then raise exception 'ai_credit_apply_flag_required'; end if;
  return private.ai_credit_operator_preview(p_operation,p_payload);
 end if;
 if btrim(coalesce(p_preview_token,''))='' or btrim(coalesce(p_idempotency_key,''))=''
  or btrim(coalesce(p_actor,''))='' or btrim(coalesce(p_reason,''))='' then raise exception 'ai_credit_apply_metadata_required'; end if;
 if length(p_idempotency_key)>512 or length(p_actor)>512 or length(p_reason)>2048
  then raise exception 'ai_credit_apply_metadata_too_long'; end if;
 perform pg_advisory_xact_lock(hashtextextended('ai-credit-operator:'||p_idempotency_key,0));
 select * into existing from public.ai_credit_operator_actions where idempotency_key=p_idempotency_key;
 if found then
  if (existing.operation,existing.input,existing.preview_token,existing.actor,existing.reason)
   is distinct from (p_operation,p_payload,p_preview_token,p_actor,p_reason) then raise exception 'ai_credit_idempotency_conflict'; end if;
  return existing.result||jsonb_build_object('outcome','replay');
 end if;
 plan:=private.ai_credit_operator_preview(p_operation,p_payload);
 for account in
  select distinct source.account_id from public.ai_budget_periods source
   where source.id in (select value::uuid from jsonb_array_elements_text(plan->'affectedPeriodIds'))
  union
  select (c->>'accountId')::uuid from jsonb_array_elements(coalesce(plan->'details'->'candidates','[]'::jsonb)) c
  order by 1
 loop perform private.billing_lock_owner(account); end loop;
 plan:=private.ai_credit_operator_preview(p_operation,p_payload);
 if plan->>'previewToken' is distinct from p_preview_token then raise exception 'ai_credit_stale_preview'; end if;
 if p_operation='reconcile' then
  for candidate in select value from jsonb_array_elements(plan->'details'->'candidates') loop
   if candidate->>'disposition'='pending' then continue; end if;
   perform private.billing_terminal((candidate->>'accountId')::uuid,candidate->>'requestId',
    candidate->>'disposition'='finalize',candidate->>'evidenceRef');
   update public.ai_credit_requests set operator_action_id=action_id where id=(candidate->>'requestRecordId')::uuid;
   update public.ai_budget_ledger set operator_action_id=action_id
    where request_record_id=(candidate->>'requestRecordId')::uuid and entry_type in ('finalize','release') and operator_action_id is null;
  end loop;
 else
  units:=(p_payload->>'units')::bigint;
  for g in select * from public.ai_budget_periods source
   where source.id in (select value::uuid from jsonb_array_elements_text(plan->'affectedPeriodIds')) order by source.id loop
   if not private.billing_live(g,clock_timestamp()) then raise exception 'ai_credit_stale_preview'; end if;
   if p_operation='negative-adjustment' then
    update public.ai_budget_periods set expired_units=private.ai_checked_add(expired_units,units) where id=g.id;
   else
    update public.ai_budget_periods set bonus_units=private.ai_checked_add(bonus_units,units) where id=g.id;
   end if;
   insert into public.ai_budget_ledger(account_id,period_id,policy_id,entry_type,amount_units,idempotency_key,reason,operator_action_id)
    values(g.account_id,g.id,g.policy_id,case when p_operation='negative-adjustment' then 'adjustment_debit' else 'adjustment_credit' end,
     units,'operator:'||p_idempotency_key||':'||g.id,p_reason,action_id);
  end loop;
 end if;
 result:=plan||jsonb_build_object('outcome','applied','actionId',action_id,
  'after',private.ai_operator_periods_by_ids(plan->'affectedPeriodIds'));
 insert into public.ai_credit_operator_actions(id,operation,input,preview_token,idempotency_key,actor,reason,result)
  values(action_id,p_operation,p_payload,p_preview_token,p_idempotency_key,p_actor,p_reason,result);
 return result;
end $$;

create or replace function private.ai_operator_request_buckets(p_account_id uuid,p_tier text)
returns jsonb language sql stable security definer set search_path='' as $$
 with scoped as (
  select request.* from public.ai_credit_requests request
   where (p_account_id is null or request.account_id=p_account_id)
    and (p_tier is null or exists(select 1 from public.ai_budget_periods source
      where source.id=request.period_id and source.tier=p_tier))
 ), releases as (
  select entry.request_record_id,sum(entry.amount_units) as units from public.ai_budget_ledger entry
   join scoped request on request.id=entry.request_record_id
   where entry.entry_type='release' group by entry.request_record_id
 ), grouped as (
  select resource.name,jsonb_build_object(
    'reserved',jsonb_build_object('count',count(*) filter(where request.status in ('reserved','unknown')),
      'heldUnits',coalesce(sum(request.reserved_units) filter(where request.status in ('reserved','unknown')),0)::text),
    'incident',jsonb_build_object('count',count(*) filter(where request.status='incident'),
      'heldUnits',coalesce(sum(greatest(request.reserved_units-coalesce(releases.units,0),0))
        filter(where request.status='incident'),0)::text),
    'capped',jsonb_build_object('count',count(*) filter(where request.status='finalized' and request.terminal_reason='charge_capped'),
      'heldUnits','0')) as buckets
   from unnest(array['ai','publishing','api_reply']) resource(name)
   left join scoped request on request.resource=resource.name
   left join releases on releases.request_record_id=request.id group by resource.name
 )
 select jsonb_object_agg(name,buckets) from grouped;
$$;

create function public.ai_credit_operator_inspect(p_account_id uuid,p_tier text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare response jsonb;
begin
 if (p_account_id is null)=(p_tier is null) then raise exception 'ai_credit_inspection_scope_required'; end if;
 if p_tier is not null and p_tier not in ('guest','free','pro','advanced') then raise exception 'policy_unresolved'; end if;
 select jsonb_build_object('scope',jsonb_build_object('accountId',p_account_id,'tier',p_tier),
  'policies',coalesce((select jsonb_agg(jsonb_build_object('id',policy.id,'version',policy.version,'tier',policy.tier,
    'grantUnits',policy.grant_units::text,'intervalKind',policy.interval_kind,'effectiveAt',policy.effective_at) order by policy.effective_at,policy.id)
    from public.ai_budget_policies policy where p_tier is null or policy.tier=p_tier),'[]'::jsonb),
  'periods',coalesce((select jsonb_agg(private.ai_operator_period_json(source) order by source.account_id,source.id)
    from public.ai_budget_periods source where (p_account_id is null or source.account_id=p_account_id)
     and (p_tier is null or source.tier=p_tier)),'[]'::jsonb),
  'requests',coalesce((select jsonb_agg(jsonb_build_object('requestId',request.request_id,'periodId',request.period_id,
    'resource',request.resource,'fundingKind',request.funding_kind,'status',request.status,
    'reservedUnits',request.reserved_units::text,'chargedUnits',request.charged_units::text,
    'leaseExpiresAt',request.lease_expires_at,'terminalReason',request.terminal_reason) order by request.account_id,request.id)
    from public.ai_credit_requests request where (p_account_id is null or request.account_id=p_account_id)
     and (p_tier is null or exists(select 1 from public.ai_budget_periods source where source.id=request.period_id and source.tier=p_tier))),'[]'::jsonb),
  'requestBuckets',private.ai_operator_request_buckets(p_account_id,p_tier),
  'capped',(select jsonb_build_object('count',count(*),
    'absorbedUnits',coalesce(sum((incident.details->>'absorbedUnits')::numeric),0)::text)
    from public.ai_reconciliation_incidents incident
    join public.ai_credit_requests request on request.id=incident.request_record_id
    join public.ai_budget_periods source on source.id=request.period_id
    where incident.reason='charge_exceeds_reserve' and incident.status='resolved'
      and request.status='finalized' and request.terminal_reason='charge_capped'
      and (p_account_id is null or incident.account_id=p_account_id)
      and (p_tier is null or source.tier=p_tier)),
  'incidents',coalesce((select jsonb_agg(to_jsonb(incident) order by incident.id) from public.ai_reconciliation_incidents incident
    where (p_account_id is null or incident.account_id=p_account_id) and (p_tier is null or exists(
      select 1 from public.ai_credit_requests request join public.ai_budget_periods source on source.id=request.period_id
       where request.id=incident.request_record_id and source.tier=p_tier))),'[]'::jsonb),
  'operatorActions',coalesce((select jsonb_agg(to_jsonb(action) order by action.created_at,action.id)
    from public.ai_credit_operator_actions action where (p_account_id is null or action.input->>'accountId'=p_account_id::text
      or exists(select 1 from jsonb_array_elements(action.result->'before') source where source->>'accountId'=p_account_id::text))
     and (p_tier is null or action.input->>'tier'=p_tier
      or exists(select 1 from jsonb_array_elements(action.result->'before') source where source->>'tier'=p_tier))),'[]'::jsonb)) into response;
 return response;
end $$;

do $$
declare item record;
begin
 for item in select c.oid::regclass as relation from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname='public' and c.relname in ('ai_resource_allocations','ai_accounting_evidence',
   'ai_billing_releases','ai_billing_release_members','ai_mission_namespaces','ai_mission_achievements',
   'ai_dispatch_bindings','ai_paid_refund_holds','ai_paid_revocations') loop
  execute format('alter table %s owner to postgres',item.relation);
  execute format('alter table %s enable row level security',item.relation);
  execute format('revoke all on table %s from public, anon, authenticated, service_role',item.relation);
  execute format('grant select on table %s to service_role',item.relation);
 end loop;
 for item in select p.oid::regprocedure as signature,n.nspname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where (n.nspname='private' and (p.proname like 'billing_%' or p.proname in
    ('ai_credit_operator_preview','ai_operator_period_json','ai_operator_periods_by_ids','ai_operator_request_buckets','record_composer_batch_provider_calls')))
   or (n.nspname='public' and (p.proname like 'billing_%' or p.proname in
     ('home_bind_sponsored_receipt','home_apply_sponsored_result','home_reconcile_preparation',
      'ai_credit_operator_operation','ai_credit_operator_inspect','claim_composer_chat_turn','claim_composer_generation_attempt','commit_composer_generation','commit_composer_batch_generation'))) loop
  execute format('alter function %s owner to postgres',item.signature);
  execute format('revoke all on function %s from public, anon, authenticated, service_role',item.signature);
  if item.nspname='public' then execute format('grant execute on function %s to service_role',item.signature); end if;
 end loop;
end $$;
commit;
