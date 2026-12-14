-- Run with psql -v ON_ERROR_STOP=1 on a disposable local replay only.
begin;
do $$
declare
  u uuid := gen_random_uuid();
  other_user uuid := gen_random_uuid();
  w uuid := gen_random_uuid();
  r uuid := gen_random_uuid();
  draft jsonb := '{"about":"topic","shape":"free","text":"Synthetic draft"}';
  saved jsonb;
  repeated jsonb;
begin
  insert into auth.users (id) values (u), (other_user);
  insert into public.workspaces (id, owner_id, name, slug) values (w, u, 'Fixture', w::text);
  insert into public.studio_runs (id, user_id, kind, posts_target) values (r, u, 'manual', 1);
  saved := public.selfhost_studio_manual_post_commit(u,w,r,current_date,'fixture',0,draft);
  repeated := public.selfhost_studio_manual_post_commit(u,w,r,current_date,'fixture',0,draft);
  assert saved->>'status' = 'saved' and repeated->>'status' = 'replay' and saved->>'postId' = repeated->>'postId';
  begin
    perform public.selfhost_studio_manual_post_commit(u,w,r,current_date,'fixture',0,draft || '{"text":"Changed"}');
    raise exception 'conflict accepted';
  exception when raise_exception then
    if sqlerrm <> 'studio_save_conflict' then raise; end if;
  end;
  begin
    perform public.selfhost_studio_manual_post_commit(other_user,w,r,current_date,'fixture',0,draft);
    raise exception 'wrong owner accepted';
  exception when raise_exception then
    if sqlerrm <> 'invalid_studio_scope' then raise; end if;
  end;
  begin
    perform public.selfhost_studio_manual_post_commit(u,w,r,current_date,'',0,draft);
    raise exception 'invalid save accepted';
  exception when check_violation then null;
  end;
  assert (select count(*) from public.studio_posts where user_id = u) = 1;
  assert (select count(*) from public.studio_manual_saves where user_id = u) = 1;
  assert not exists (select from public.ai_credit_requests where account_id = u);
  assert not has_function_privilege('authenticated', 'public.selfhost_studio_manual_post_commit(uuid,uuid,uuid,date,text,int,jsonb)', 'execute');
  assert not has_function_privilege('anon', 'public.selfhost_studio_manual_post_commit(uuid,uuid,uuid,date,text,int,jsonb)', 'execute');
  assert has_function_privilege('service_role', 'public.selfhost_studio_manual_post_commit(uuid,uuid,uuid,date,text,int,jsonb)', 'execute');
end $$;
rollback;
