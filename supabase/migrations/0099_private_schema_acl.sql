begin;


revoke execute on all functions in schema private from public;
revoke execute on all functions in schema private from anon, authenticated, service_role;

grant execute on function private.is_valid_opportunity_source_states(jsonb) to service_role;
grant execute on function private.valid_composer_reply_target(jsonb) to service_role;
grant execute on function private.valid_composer_source_card(jsonb) to service_role;
grant execute on function private.valid_composer_source_snapshot(jsonb, text, text) to service_role;

grant execute on function private.user_workspace_ids() to anon, authenticated;

alter default privileges for role postgres
  revoke execute on functions from public;

alter default privileges for role postgres in schema public
  grant execute on functions to anon, authenticated, service_role;

commit;
