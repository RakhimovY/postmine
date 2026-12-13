insert into public.ai_budget_rates (
  policy_id, provider, model, usage_kind, rate_nano_usd_per_million
)
select source.policy_id, target.provider, target.model, source.usage_kind,
       case
         when target.model = 'gemini-3.8-flash' and source.usage_kind = 'input_tokens' then 750000000
         when target.model = 'gemini-3.8-flash' then 3750000000
         when source.usage_kind = 'input_tokens' then 300000000
         else 1200000000
       end
  from public.ai_budget_rates source
 cross join (values
   ('google', 'gemini-3.8-flash'),
   ('deepseek', 'deepseek-flash')
 ) as target(provider, model)
 where source.provider = 'google'
   and source.model = 'gemini-3.7-flash'
   and source.usage_kind in ('input_tokens', 'output_tokens')
on conflict (policy_id, provider, model, usage_kind) do nothing;
