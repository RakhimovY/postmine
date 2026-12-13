create or replace function public.billing_register_catalog_slot(p_slot text,p_product_id text,p_price_id text,p_discount_id text)
returns setof public.billing_product_catalog
language plpgsql security definer set search_path='' as $fn_register_catalog$
declare stored public.billing_product_catalog; pinned_net bigint;
begin
 perform pg_advisory_xact_lock(hashtextextended('billing_product_catalog',0));
 pinned_net:=case p_slot when 'starter_monthly' then 2900 when 'pro_monthly' then 4900 when 'advanced_monthly' then 9900
  when 'advanced_first_month_promo' then 3900
  when 'ultra_4k_monthly' then 9900 when 'ultra_10k_monthly' then 21900 when 'ultra_20k_monthly' then 39900
  when 'ultra_50k_monthly' then 89900 when 'ultra_100k_monthly' then 164900
  when 'starter_yearly' then 29000 when 'pro_yearly' then 49000 when 'ultra_4k_yearly' then 99000
  when 'ultra_10k_yearly' then 219000 when 'ultra_20k_yearly' then 399000 when 'ultra_50k_yearly' then 899000
  when 'ultra_100k_yearly' then 1649000
  when 'topup_400' then 1000 when 'topup_1000' then 2500 when 'topup_2000' then 5000
  else null end;
 if pinned_net is null or coalesce(btrim(p_product_id),'')='' or
  (p_slot='advanced_first_month_promo' and (p_price_id is not null or coalesce(btrim(p_discount_id),'')=''))
  or (p_slot<>'advanced_first_month_promo' and (p_discount_id is not null or coalesce(btrim(p_price_id),'')=''))
 then raise exception 'catalog_conflict'; end if;
 select * into stored from public.billing_product_catalog where slot=p_slot order by generation desc limit 1;
 if not found or stored.product_id is distinct from p_product_id then
  insert into public.billing_product_catalog(slot,generation,product_id,price_id,discount_id,net_amount_cents)
   values(p_slot,coalesce(stored.generation,0)+1,p_product_id,p_price_id,p_discount_id,pinned_net) on conflict do nothing;
  select * into stored from public.billing_product_catalog where slot=p_slot order by generation desc limit 1;
 end if;
 if stored.product_id is distinct from p_product_id or stored.price_id is distinct from p_price_id
  or stored.discount_id is distinct from p_discount_id or stored.currency<>'usd' or stored.net_amount_cents<>pinned_net
 then raise exception 'catalog_conflict'; end if;
 return next stored;
end $fn_register_catalog$;
