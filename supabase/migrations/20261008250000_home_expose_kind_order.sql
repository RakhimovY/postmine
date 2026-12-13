begin;

create or replace function private.home_expose(s public.home_scopes,a public.home_attempts,p_prior boolean) returns void
language plpgsql security definer set search_path='' as $$
declare t public.home_targets; slots jsonb; n timestamptz:=clock_timestamp(); pos bigint:=s.next_position;
  total integer; own_total integer; eligible boolean;
begin
  perform 1 from public.home_attempts where scope_id=s.id order by id for update;
  perform 1 from public.home_targets where scope_id=s.id order by target_key for update;
  for t in select * from public.home_targets where scope_id=s.id
    and (attempt_id=a.id or (position is not null and handled_at is null)) order by position nulls last,reservation_ordinal,target_key loop
    if t.attempt_id=a.id or t.handled_at is null then perform private.home_participate(s.id,a.id,t.id); end if;
  end loop;
  for t in select * from public.home_targets where scope_id=s.id and handled_at is null and position is null
    and (p_prior or attempt_id=a.id)
    order by attempt_id,case when source='mentions' then 0 when kind='own' then 2 else 1 end,reservation_ordinal,target_key loop
    slots:=private.home_public_slots(s.id,t.id);
    if jsonb_array_length(slots)<>(case when t.kind='own' then 3 else 1 end)
      or (select count(*) from public.home_draft_refs where card_id=t.id and scope_id=s.id)<>(case when t.kind='own' then 3 else 1 end)
      or t.candidate->'scope'<>jsonb_build_object('userId',s.user_id,'workspaceId',s.workspace_id,'xAccountId',s.x_account_id)
      or t.candidate->>'targetKey' is distinct from t.target_key
      or t.candidate->>'source' is distinct from t.source or t.candidate->>'kind' is distinct from t.kind
      or exists(select 1 from jsonb_array_elements(slots) slot where slot->>'requestRecordId' is not null
        and not coalesce((slot->>'bindingValid')::boolean,false))
      or not exists(select 1 from public.home_source_steps source where source.scope_id=s.id
        and source.attempt_id=t.attempt_id and source.source=t.source
        and exists(select 1 from jsonb_array_elements(source.checkpoint->'candidates') candidate where candidate=t.candidate))
    then continue; end if;
    eligible:=exists(select 1 from jsonb_array_elements(slots) v where (v->>'accepted')::boolean
      or (t.kind='reply' and (v->>'bindingValid')::boolean and ((v->>'failed')::boolean or (v->>'ended')::boolean)));
    if not eligible then continue; end if;
    select count(*),count(*) filter(where card.kind='own') into total,own_total
      from public.home_targets card where card.scope_id=s.id and (
        (card.handled_at is null and (card.position is not null or (card.attempt_id=a.id and card.capacity_active)))
        or exists(select 1 from public.home_attempt_cards member where member.attempt_id=a.id and member.card_id=card.id));
    if not exists(select 1 from public.home_attempt_cards where attempt_id=a.id and card_id=t.id)
      and (total>=10 or (t.kind='own' and own_total>=2)) then continue; end if;
    perform private.home_participate(s.id,a.id,t.id);
    update public.home_targets set position=pos,first_shown_at=n,revision=revision+1 where id=t.id;
    pos:=pos+1;
  end loop;
  update public.home_scopes set next_position=pos where id=s.id;
end $$;

commit;
