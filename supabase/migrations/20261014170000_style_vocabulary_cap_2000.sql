
alter table public.tone_profiles drop constraint tone_profiles_style_vocabulary_length_check;
alter table public.tone_profiles add constraint tone_profiles_style_vocabulary_length_check
  check (style_vocabulary is null or char_length(style_vocabulary) <= 2000);

create or replace function public.save_style_guide(p_workspace_id uuid,p_edits jsonb,p_writer uuid,p_seq bigint)
returns table(field text,value text,rev bigint,edited boolean,accepted boolean)
language plpgsql security definer set search_path='' as $$
declare v_row public.tone_profiles%rowtype; v_key text; v_edit jsonb; v_value text; v_base bigint; v_ok boolean;
begin
 if p_workspace_id is null or p_writer is null or p_seq is null or p_seq<=0 then raise exception 'style_guide_edit_required'; end if;
 if jsonb_typeof(p_edits)<>'object' or not (p_edits ?| array['audience','styleVocabulary'])
  or exists(select 1 from jsonb_object_keys(p_edits) k where k not in ('audience','styleVocabulary')) then raise exception 'style_guide_edit_required'; end if;
 insert into public.tone_profiles as t (workspace_id,source,profile_json) values (p_workspace_id,'none','{}')
  on conflict (workspace_id) do nothing;
 select * into v_row from public.tone_profiles t where t.workspace_id=p_workspace_id for update;
 for v_key in select k from jsonb_object_keys(p_edits) k order by k loop
  v_edit:=p_edits->v_key;
  v_value:=v_edit->>'value'; v_base:=(v_edit->>'baseRev')::bigint;
  if v_value is null or v_base is null or v_base<0 then raise exception 'style_guide_edit_required'; end if;
  if v_key='audience' then
   if char_length(v_value)>600 then raise exception 'style_guide_too_long'; end if;
   v_ok:=case when v_row.audience_writer is not distinct from p_writer
    then p_seq>v_row.audience_seq and v_base>=v_row.audience_writer_since_rev
    else v_base=v_row.audience_rev end;
   if v_ok then
    update public.tone_profiles t set audience=v_value,audience_edited=true,audience_rev=t.audience_rev+1,audience_seq=p_seq,
     audience_writer_since_rev=case when t.audience_writer is not distinct from p_writer then t.audience_writer_since_rev else t.audience_rev end,
     audience_writer=p_writer
     where t.workspace_id=p_workspace_id returning * into v_row;
   end if;
   field:='audience'; value:=v_row.audience; rev:=v_row.audience_rev; edited:=v_row.audience_edited; accepted:=v_ok;
  else
   if char_length(v_value)>2000 then raise exception 'style_guide_too_long'; end if;
   v_ok:=case when v_row.style_vocabulary_writer is not distinct from p_writer
    then p_seq>v_row.style_vocabulary_seq and v_base>=v_row.style_vocabulary_writer_since_rev
    else v_base=v_row.style_vocabulary_rev end;
   if v_ok then
    update public.tone_profiles t set style_vocabulary=v_value,style_vocabulary_edited=true,style_vocabulary_rev=t.style_vocabulary_rev+1,style_vocabulary_seq=p_seq,
     style_vocabulary_writer_since_rev=case when t.style_vocabulary_writer is not distinct from p_writer then t.style_vocabulary_writer_since_rev else t.style_vocabulary_rev end,
     style_vocabulary_writer=p_writer
     where t.workspace_id=p_workspace_id returning * into v_row;
   end if;
   field:='styleVocabulary'; value:=v_row.style_vocabulary; rev:=v_row.style_vocabulary_rev; edited:=v_row.style_vocabulary_edited; accepted:=v_ok;
  end if;
  return next;
 end loop;
end $$;
revoke all on function public.save_style_guide(uuid, jsonb, uuid, bigint) from public, anon, authenticated;
grant execute on function public.save_style_guide(uuid, jsonb, uuid, bigint) to service_role;
