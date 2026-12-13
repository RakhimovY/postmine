
alter table llm_call_metrics
  add column if not exists input_tokens  integer,
  add column if not exists output_tokens integer;

comment on column llm_call_metrics.input_tokens is
  'provider-reported billable input tokens for this call. Null when usage is unavailable or no model call fired.';
comment on column llm_call_metrics.output_tokens is
  'provider-reported billable output tokens for this call, including thinking/reasoning tokens. Null when usage is unavailable or no model call fired.';
