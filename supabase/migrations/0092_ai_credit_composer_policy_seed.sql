
insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select p.id, 'composer_chat', 'generation', true, 10000000
  from public.ai_budget_policies p
on conflict (policy_id, action, stage) do nothing;

insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select p.id, 'composer_chat', 'selective_retry', false, 5000000
  from public.ai_budget_policies p
on conflict (policy_id, action, stage) do nothing;

insert into public.ai_budget_rates (
  policy_id,
  provider,
  model,
  usage_kind,
  rate_nano_usd_per_million
)
select p.id, 'google', 'gemini-3.7-flash', 'input_tokens', 750000000
  from public.ai_budget_policies p
on conflict (policy_id, provider, model, usage_kind) do nothing;

insert into public.ai_budget_rates (
  policy_id,
  provider,
  model,
  usage_kind,
  rate_nano_usd_per_million
)
select p.id, 'google', 'gemini-3.7-flash', 'output_tokens', 3750000000
  from public.ai_budget_policies p
on conflict (policy_id, provider, model, usage_kind) do nothing;
