
create table public.chat_memory (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  text text not null check (char_length(text) between 1 and 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index chat_memory_user_created_idx on public.chat_memory (user_id, created_at desc, id desc);

alter table public.chat_memory enable row level security;

revoke all on public.chat_memory from public, anon, authenticated;
grant select, delete on public.chat_memory to authenticated;
grant select, insert, update, delete on public.chat_memory to service_role;

create policy chat_memory_owner_select on public.chat_memory for select to authenticated
  using (user_id = (select auth.uid()));
create policy chat_memory_owner_delete on public.chat_memory for delete to authenticated
  using (user_id = (select auth.uid()));

create or replace function public.chat_memory_save(p_user_id uuid, p_text text) returns uuid
language plpgsql security invoker set search_path = '' as $fn$
declare v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('chat_memory:' || p_user_id::text, 0));
  insert into public.chat_memory (user_id, text, created_at, updated_at)
    values (p_user_id, p_text, clock_timestamp(), clock_timestamp())
    returning id into v_id;
  delete from public.chat_memory where id in (
    select id from public.chat_memory where user_id = p_user_id
    order by created_at desc, id desc offset 50);
  return v_id;
end
$fn$;

revoke all on function public.chat_memory_save(uuid, text) from public, anon, authenticated;
grant execute on function public.chat_memory_save(uuid, text) to service_role;
