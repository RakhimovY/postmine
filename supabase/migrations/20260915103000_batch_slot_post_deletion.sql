
alter table public.composer_batch_slots
  add column if not exists failure_reason text;

comment on column public.composer_batch_slots.failure_reason is
  'Machine reason a slot holds no usable Post. `post_deleted`: the bound Post row was deleted.';

create or replace function public.composer_batch_slot_post_unbound() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.post_id is null then
    if new.generation_status = 'ready' then
      new.generation_status := 'failed';
      new.failure_reason := 'post_deleted';
      new.updated_at := now();
    end if;
  else
    new.failure_reason := null;
  end if;
  return new;
end
$$;

create trigger composer_batch_slots_post_unbound
  before update on public.composer_batch_slots
  for each row
  when (new.post_id is distinct from old.post_id)
  execute function public.composer_batch_slot_post_unbound();
