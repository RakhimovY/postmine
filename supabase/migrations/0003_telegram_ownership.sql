

create table telegram_identities (
  workspace_id      uuid   not null references workspaces (id) on delete cascade,
  telegram_user_id  bigint not null,
  telegram_username text,
  linked_by         uuid   references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  primary key (workspace_id, telegram_user_id)
);

create index telegram_identities_tg_user on telegram_identities (telegram_user_id);


create table telegram_link_tokens (
  id           uuid primary key default gen_random_uuid(),
  token_hash   text not null unique,         -- sha256(token), hex
  workspace_id uuid not null references workspaces (id) on delete cascade,
  created_by   uuid not null references auth.users (id) on delete cascade,
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  created_at   timestamptz not null default now()
);

create index telegram_link_tokens_workspace on telegram_link_tokens (workspace_id);


create table telegram_promotions (
  chat_id      bigint primary key,
  from_user_id bigint,
  chat_type    text,
  title        text,
  username     text,
  bot_status   text not null,                -- administrator | member | left | kicked | restricted
  can_post     boolean not null default false,
  updated_at   timestamptz not null default now(),
  created_at   timestamptz not null default now()
);

create index telegram_promotions_from_user on telegram_promotions (from_user_id);


create unique index social_accounts_tg_chat_active
  on social_accounts ((meta ->> 'chatId'))
  where platform = 'telegram'
    and disconnected_at is null
    and (meta ->> 'chatId') is not null;


alter table telegram_identities  enable row level security;
alter table telegram_link_tokens enable row level security;
alter table telegram_promotions  enable row level security;

