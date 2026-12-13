begin;

create table public.billing_customer_rebinds (
 polar_customer_id text primary key check(btrim(polar_customer_id)<>''),
 owner_id uuid not null references auth.users(id) on delete cascade,
 stale_external_id text,
 approved_by text not null check(btrim(approved_by)<>''),
 reason text not null check(btrim(reason)<>''),
 evidence_ref text,
 history_grant boolean not null default false,
 created_at timestamptz not null default now()
);
alter table public.billing_customer_rebinds owner to postgres;
alter table public.billing_customer_rebinds enable row level security;
revoke all on table public.billing_customer_rebinds from public,anon,authenticated,service_role;
grant select on table public.billing_customer_rebinds to service_role;

alter table public.webhook_events add column unresolved_reason text, add column subscription_id text;

create or replace function public.billing_finalize_provider_revocation(p_owner uuid,p_subscription_id text,p_attempt_token uuid,p_evidence jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare operation public.billing_provider_revocations; n timestamptz; modified timestamptz;
begin
 perform private.billing_lock_owner(p_owner);
 select * into operation from public.billing_provider_revocations
  where owner_id=p_owner and subscription_id=p_subscription_id for update;
 if not found then raise exception 'provider_revocation_not_found'; end if;
 if p_attempt_token is null or operation.attempt_token is distinct from p_attempt_token then
  raise exception 'provider_revocation_attempt_lost';
 end if;
 if operation.state='confirmed' then return jsonb_build_object('disposition','confirmed'); end if;
 if operation.state<>'attempting' then raise exception 'provider_revocation_attempt_lost'; end if;
 n:=clock_timestamp();
 if jsonb_typeof(p_evidence) is distinct from 'object'
  or p_evidence->>'subscriptionId' is distinct from p_subscription_id
  or p_evidence->>'customerId' is distinct from operation.customer_id
  or (p_evidence->>'externalCustomerId' is not null and p_evidence->>'externalCustomerId'<>p_owner::text and not (
   exists(select 1 from public.billing_customer_rebinds r where r.polar_customer_id=operation.customer_id
    and r.owner_id=p_owner and r.stale_external_id=p_evidence->>'externalCustomerId')
   and not exists(select 1 from auth.users u where u.id::text=p_evidence->>'externalCustomerId')))
  or not coalesce(p_evidence->>'status'='revoked' or (p_evidence->>'status'='canceled'
   and (p_evidence->>'endedAt' is not null or p_evidence->'cancelAtPeriodEnd'='false'::jsonb)),false)
 then raise exception 'evidence_mismatch'; end if;
 if p_evidence->>'endedAt' is not null and (p_evidence->>'endedAt')::timestamptz>n then
  raise exception 'evidence_mismatch'; end if;
 modified:=(p_evidence->>'modifiedAt')::timestamptz;
 if modified is null or modified>n then raise exception 'evidence_mismatch'; end if;
 update public.billing_account set status='revoked',plan='none',cancel_at_period_end=false,
  max_workspaces=1,max_seats=1,last_event_at=greatest(last_event_at,modified),updated_at=n
  where owner_id=p_owner and polar_subscription_id=p_subscription_id and polar_customer_id=operation.customer_id;
 update public.billing_provider_revocations set state='confirmed',lease_expires_at=null,
  confirmed_at=n,evidence=p_evidence where owner_id=p_owner and subscription_id=p_subscription_id;
 return jsonb_build_object('disposition','confirmed');
end $$;
alter function public.billing_finalize_provider_revocation(uuid,text,uuid,jsonb) owner to postgres;
revoke all on function public.billing_finalize_provider_revocation(uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.billing_finalize_provider_revocation(uuid,text,uuid,jsonb) to service_role;

 commit;
