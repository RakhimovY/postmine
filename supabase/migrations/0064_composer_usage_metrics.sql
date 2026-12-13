
alter table public.llm_call_metrics
  add column if not exists total_input_tokens integer,
  add column if not exists total_output_tokens integer,
  add column if not exists total_thought_tokens integer,
  add column if not exists total_cached_tokens integer,
  add column if not exists total_tool_use_tokens integer,
  add column if not exists total_tokens integer;

comment on column public.llm_call_metrics.total_input_tokens is 'provider total input tokens for this individual call; null when unavailable.';
comment on column public.llm_call_metrics.total_output_tokens is 'provider total output tokens for this individual call; null when unavailable.';
comment on column public.llm_call_metrics.total_thought_tokens is 'provider thought tokens for this individual call; null when unavailable.';
comment on column public.llm_call_metrics.total_cached_tokens is 'provider cached tokens for this individual call; null when unavailable.';
comment on column public.llm_call_metrics.total_tool_use_tokens is 'provider tool-use tokens for this individual call; null when unavailable.';
comment on column public.llm_call_metrics.total_tokens is 'provider total tokens for this individual call; null when unavailable.';
