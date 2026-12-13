
alter table llm_call_metrics
  add column if not exists rung            integer,  -- 1-based MODEL_LADDER rung; null on a cache hit
  add column if not exists reasoning_tokens integer; -- thinking tokens burned; null when unknown

comment on column llm_call_metrics.rung is
  '1-based MODEL_LADDER rung this call used. On the success row = which rung succeeded; null on a cache hit (no model call).';
comment on column llm_call_metrics.reasoning_tokens is
  'reasoning/thinking tokens the call burned (0/low expected - thinking is disabled on the Gemini rungs; a spike flags a thinkingConfig regression). Null when the provider does not report it.';

create index if not exists llm_call_metrics_rung on llm_call_metrics (rung);
