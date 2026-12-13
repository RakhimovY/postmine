
create table public.products (
  id           uuid        primary key default gen_random_uuid(),
  workspace_id uuid        not null references workspaces(id) on delete cascade,
  project_id   uuid        not null,
  url          text        not null,
  host         text        not null,
  name         text,
  subtitle     text,
  logo_url     text,
  description  text        check (char_length(description) <= 1000),
  audience     text        check (char_length(audience) <= 600),
  problem      text        check (char_length(problem) <= 600),
  updates      text        check (char_length(updates) <= 1000),   -- lines "Mon D - text", newest first
  always_link  boolean     not null default false,
  is_main      boolean     not null default false,
  position     int         not null default 0,
  read_status  text        not null default 'reading' check (read_status in ('reading', 'ready', 'failed')),
  read_at      timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint products_project_fk foreign key (project_id, workspace_id)
    references projects (id, workspace_id) on delete cascade
);

create unique index products_one_main_per_project on public.products (project_id) where is_main;
create index products_project_position on public.products (project_id, position);

create trigger products_touch
  before update on public.products
  for each row execute function touch_updated_at();

alter table public.products enable row level security;

create policy products_select on public.products for select
  using (workspace_id in (select private.user_workspace_ids()));

revoke all on public.products from anon;
revoke insert, update, delete, truncate on public.products from authenticated;
grant select on public.products to authenticated;
grant all on public.products to service_role;

create or replace function public.set_product_main(p_project uuid, p_id uuid)
returns void
language plpgsql
set search_path = public
as $$
begin
  update products set is_main = false where project_id = p_project and is_main and id <> p_id;
  update products set is_main = true where project_id = p_project and id = p_id;
end $$;

revoke all on function public.set_product_main(uuid, uuid) from public, anon, authenticated;
grant execute on function public.set_product_main(uuid, uuid) to service_role;

create or replace function public.create_product(p_workspace uuid, p_project uuid, p_url text, p_host text)
returns public.products
language plpgsql
set search_path = public
as $$
declare
  v_count int;
  v_position int;
  v_row public.products;
begin
  perform 1 from projects where id = p_project and workspace_id = p_workspace for update;
  select count(*), coalesce(max(position), -1) + 1 into v_count, v_position from products where project_id = p_project;
  if v_count >= 5 then
    raise exception 'product_limit' using errcode = 'P0001';
  end if;
  insert into products (workspace_id, project_id, url, host, is_main, position, read_status)
    values (p_workspace, p_project, p_url, p_host, v_count = 0, v_position, 'reading')
    returning * into v_row;
  return v_row;
end $$;

revoke all on function public.create_product(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.create_product(uuid, uuid, text, text) to service_role;
