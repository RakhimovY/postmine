create policy api_keys_anon_insert_restrictive
  on public.api_keys as restrictive for insert to authenticated
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy api_keys_anon_update_restrictive
  on public.api_keys as restrictive for update to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy api_keys_anon_delete_restrictive
  on public.api_keys as restrictive for delete to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create policy social_accounts_anon_insert_restrictive
  on public.social_accounts as restrictive for insert to authenticated
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy social_accounts_anon_update_restrictive
  on public.social_accounts as restrictive for update to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy social_accounts_anon_delete_restrictive
  on public.social_accounts as restrictive for delete to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create policy billing_account_anon_insert_restrictive
  on public.billing_account as restrictive for insert to authenticated
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy billing_account_anon_update_restrictive
  on public.billing_account as restrictive for update to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy billing_account_anon_delete_restrictive
  on public.billing_account as restrictive for delete to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create policy posts_anon_insert_restrictive
  on public.posts as restrictive for insert to authenticated
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy posts_anon_update_restrictive
  on public.posts as restrictive for update to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy posts_anon_delete_restrictive
  on public.posts as restrictive for delete to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create policy post_targets_anon_insert_restrictive
  on public.post_targets as restrictive for insert to authenticated
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy post_targets_anon_update_restrictive
  on public.post_targets as restrictive for update to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy post_targets_anon_delete_restrictive
  on public.post_targets as restrictive for delete to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create policy tone_profiles_anon_insert_restrictive
  on public.tone_profiles as restrictive for insert to authenticated
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy tone_profiles_anon_update_restrictive
  on public.tone_profiles as restrictive for update to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy tone_profiles_anon_delete_restrictive
  on public.tone_profiles as restrictive for delete to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);

create policy workspace_agent_settings_anon_insert_restrictive
  on public.workspace_agent_settings as restrictive for insert to authenticated
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy workspace_agent_settings_anon_update_restrictive
  on public.workspace_agent_settings as restrictive for update to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false)
  with check ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
create policy workspace_agent_settings_anon_delete_restrictive
  on public.workspace_agent_settings as restrictive for delete to authenticated
  using ((select (auth.jwt()->>'is_anonymous')::boolean) is false);
