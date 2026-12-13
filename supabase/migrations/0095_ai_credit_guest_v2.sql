
insert into public.ai_budget_policies (version, tier, grant_units, interval_kind, effective_at)
values ('guest-v2', 'guest', 50000000, 'lifetime', now())
on conflict (version) do nothing;

insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select p.id, 'composer_chat', 'generation', true, 10000000
  from public.ai_budget_policies p
 where p.version = 'guest-v2'
on conflict (policy_id, action, stage) do nothing;

insert into public.ai_budget_action_envelopes (policy_id, action, stage, mandatory, max_units)
select p.id, 'composer_chat', 'selective_retry', false, 5000000
  from public.ai_budget_policies p
 where p.version = 'guest-v2'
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
 where p.version = 'guest-v2'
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
 where p.version = 'guest-v2'
on conflict (policy_id, provider, model, usage_kind) do nothing;

do $$
declare
  v_now timestamptz := now();
  v_period record;
begin
  for v_period in
    select period.account_id, period.id
      from public.ai_budget_periods period
      join public.ai_budget_policies policy on policy.id = period.policy_id
     where period.tier = 'guest'
       and period.status = 'active'
       and period.starts_at <= v_now
       and (period.ends_at is null or period.ends_at > v_now)
       and policy.version = 'guest-v1'
  loop
    perform public.ai_apply_policy_bonus(
      v_period.account_id,
      v_period.id,
      'guest-v2',
      'guest-v2-uplift',
      v_now
    );
  end loop;
end
$$;
