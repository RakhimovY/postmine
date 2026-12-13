create table public.studio_manual_saves (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  request_id text        not null check (char_length(request_id) between 1 and 80),
  post_index int         not null check (post_index >= 0),
  post_id    uuid        not null references public.studio_posts (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, request_id, post_index)
);
alter table public.studio_manual_saves enable row level security;
revoke all on public.studio_manual_saves from anon, authenticated;
grant all on public.studio_manual_saves to service_role;

create function public.studio_manual_post_commit(p_user uuid, p_workspace uuid, p_run uuid, p_day date, p_call text,
  p_index int, p_policy_version text, p_fingerprint text, p_post jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  n timestamptz := clock_timestamp();
  r public.ai_credit_requests;
  ledger_request text := p_call || ':' || p_index::text;
  result_ref text := 'studio-result:' || ledger_request;
  held uuid;
  v_post uuid;
begin
  perform private.billing_lock_owner(p_user);
  select post_id into held from public.studio_manual_saves
    where user_id = p_user and request_id = p_call and post_index = p_index;
  if found then return jsonb_build_object('status', 'replay', 'postId', held); end if;
  perform public.billing_reserve(p_user, jsonb_build_object('requestId', ledger_request,
    'leaseExpiresAt', to_jsonb(n + interval '5 minutes'), 'dispatchEvidenceRef', null,
    'quote', jsonb_build_object('actionId', 'post_generate', 'resource', 'ai', 'costUnits', 3000000,
      'policyVersion', p_policy_version, 'payloadFingerprint', p_fingerprint)));
  perform public.billing_start_request(p_user, jsonb_build_object('requestId', ledger_request, 'payloadFingerprint', p_fingerprint));
  select * into r from public.ai_credit_requests where account_id = p_user and request_id = ledger_request for update;
  insert into public.ai_accounting_evidence (ref, account_id, kind, facts) values (result_ref, p_user, 'result',
    jsonb_build_object('requestRecordId', r.id, 'kind', 'ai_result', 'resultFingerprint', p_fingerprint,
      'completedAt', n, 'issuer', 'studio', 'payloadFingerprint', p_fingerprint));
  perform private.billing_terminal(p_user, ledger_request, true, result_ref);
  insert into public.studio_posts (user_id, workspace_id, run_id, about, about_label, shape, text, local_day)
    values (p_user, p_workspace, p_run, p_post->>'about', p_post->>'about_label', p_post->>'shape', p_post->>'text', p_day)
    returning id into v_post;
  insert into public.studio_manual_saves (user_id, request_id, post_index, post_id) values (p_user, p_call, p_index, v_post);
  return jsonb_build_object('status', 'saved', 'postId', v_post);
end $$;

revoke all on function public.studio_manual_post_commit(uuid, uuid, uuid, date, text, int, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.studio_manual_post_commit(uuid, uuid, uuid, date, text, int, text, text, jsonb) to service_role;
