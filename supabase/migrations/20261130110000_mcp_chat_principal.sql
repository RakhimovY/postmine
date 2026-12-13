
alter table public.mcp_audit alter column key_id drop not null;
alter table public.mcp_audit add column source text not null default 'key' check (source in ('key', 'chat'));
alter table public.mcp_audit add constraint mcp_audit_source_key_check check ((source = 'key') = (key_id is not null));

alter table public.mcp_idempotency drop constraint mcp_idempotency_pkey;
alter table public.mcp_idempotency alter column key_id drop not null;
alter table public.mcp_idempotency add column principal text
  generated always as (coalesce(key_id::text, 'chat:' || user_id::text)) stored;
alter table public.mcp_idempotency add constraint mcp_idempotency_pkey primary key (principal, idempotency_key);
alter table public.mcp_idempotency add constraint mcp_idempotency_principal_check check ((principal like 'chat:%') = (key_id is null));
