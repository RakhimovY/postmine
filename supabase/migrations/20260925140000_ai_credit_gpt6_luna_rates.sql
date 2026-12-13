insert into public.ai_budget_rates (
  policy_id, provider, model, usage_kind, rate_nano_usd_per_million
)
select source.policy_id, 'openai', 'gpt-6-luna', source.usage_kind,
       case when source.usage_kind = 'input_tokens' then 100000000 else 500000000 end
  from public.ai_budget_rates source
 where source.provider = 'google'
   and source.model = 'gemini-3.8-flash'
   and source.usage_kind in ('input_tokens', 'output_tokens')
on conflict (policy_id, provider, model, usage_kind) do nothing;
