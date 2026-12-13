create function public.context_select_creators(p_user uuid,p_workspace uuid,p_project uuid,p_x text,p_creator_ids jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.onboarding_signals%rowtype; cards jsonb; ids text[];
begin
 perform private.assert_onboarding_scope(p_user,p_workspace,p_project,p_x);
 select * into r from public.onboarding_signals where workspace_id=p_workspace and x_user_id=p_x for update;
 if not found then raise exception 'onboarding_not_started'; end if;
 if r.project_id<>p_project then raise exception 'onboarding_project_changed'; end if;
 if jsonb_typeof(p_creator_ids)<>'array' then raise exception 'onboarding_invalid_creators'; end if;
 select array_agg(value) into ids from jsonb_array_elements_text(p_creator_ids);
 if coalesce(cardinality(ids),0)>3 or coalesce(cardinality(ids),0)<>(select count(distinct value) from unnest(ids) value) then raise exception 'onboarding_invalid_creators'; end if;
 select coalesce(jsonb_agg(profile||jsonb_build_object('sources',sources) order by array_position(ids,creator_id)),'[]'::jsonb) into cards from public.onboarding_creator_candidates where workspace_id=p_workspace and x_user_id=p_x and creator_id=any(ids);
 if jsonb_array_length(cards)<>coalesce(cardinality(ids),0) then raise exception 'onboarding_unknown_creator'; end if;
 if cards is distinct from r.selected_creators then
  update public.onboarding_signals set selected_creators=cards,selection_version=gen_random_uuid() where workspace_id=p_workspace and x_user_id=p_x;
 end if;
 return jsonb_build_object('ok',true);
end $$;
revoke all on function public.context_select_creators(uuid,uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.context_select_creators(uuid,uuid,uuid,text,jsonb) to service_role;
