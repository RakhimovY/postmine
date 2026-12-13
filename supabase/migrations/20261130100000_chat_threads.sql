
create table public.chat_threads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 120),
  model text not null check (char_length(model) between 1 and 40),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);

create index chat_threads_user_updated_idx on public.chat_threads (user_id, updated_at desc);

create table public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  parts jsonb not null default '[]'::jsonb check (jsonb_typeof(parts) = 'array'),
  model text check (char_length(model) between 1 and 40),
  usage jsonb check (usage is null or jsonb_typeof(usage) = 'object'),
  charged_credits integer check (charged_credits is null or charged_credits >= 0),
  created_at timestamptz not null default now(),
  foreign key (thread_id, user_id) references public.chat_threads (id, user_id) on delete cascade
);

create index chat_messages_thread_created_idx on public.chat_messages (thread_id, created_at);

alter table public.chat_threads enable row level security;
alter table public.chat_messages enable row level security;

revoke all on public.chat_threads from public, anon, authenticated;
revoke all on public.chat_messages from public, anon, authenticated;
grant select on public.chat_threads to authenticated;
grant delete on public.chat_threads to authenticated;
grant select on public.chat_messages to authenticated;
grant select, insert, update, delete on public.chat_threads to service_role;
grant select, insert, update, delete on public.chat_messages to service_role;

create policy chat_threads_owner_select on public.chat_threads for select to authenticated
  using (user_id = (select auth.uid()));
create policy chat_threads_owner_delete on public.chat_threads for delete to authenticated
  using (user_id = (select auth.uid()));
create policy chat_messages_owner_select on public.chat_messages for select to authenticated
  using (user_id = (select auth.uid()));
