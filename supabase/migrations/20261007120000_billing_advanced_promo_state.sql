begin;

create function public.billing_read_advanced_promo_state(p_owner uuid,p_product_id text,p_discount_id text)
returns text
language plpgsql stable security definer set search_path='' as $$
declare account public.billing_account; attempt public.billing_pro_promo_attempts;
begin
 select * into account from public.billing_account where owner_id=p_owner;
 if not found or not exists(select 1 from auth.users where id=p_owner and is_anonymous=false)
 then return 'ineligible'; end if;
 if coalesce(p_product_id,'')='' or coalesce(p_discount_id,'')=''
  or not exists(select 1 from public.ai_accounting_evidence where account_id=p_owner and kind='product_mapping'
   and facts->>'tier'='advanced' and facts->>'currency'='usd' and facts->>'productId'=p_product_id
   and facts->>'discountId'=p_discount_id and (facts->>'netAmountCents')::bigint=3900)
 then return 'ineligible'; end if;
 select * into attempt from public.billing_pro_promo_attempts where owner_id=p_owner
  and state in ('reserved','creating','bound');
 if found and attempt.state='bound' and attempt.provider_expires_at>clock_timestamp() then return 'resumable'; end if;
 if exists(select 1 from public.billing_pro_promo_claims where owner_id=p_owner and consumed_at is not null)
 then return 'ineligible'; end if;
 begin
  perform private.billing_payment_purchase_guard(p_owner);
 exception when raise_exception then
  if sqlerrm='purchase_pending_or_existing' then return 'ineligible'; end if;
  raise;
 end;
 if attempt.attempt_id is not null then return 'ineligible'; end if;
 return 'eligible';
end $$;

alter function public.billing_read_advanced_promo_state(uuid,text,text) owner to postgres;
revoke all on function public.billing_read_advanced_promo_state(uuid,text,text) from public,anon,authenticated;
grant execute on function public.billing_read_advanced_promo_state(uuid,text,text) to service_role;

commit;
