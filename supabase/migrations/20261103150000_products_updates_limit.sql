alter table public.products drop constraint if exists products_updates_check;
alter table public.products add constraint products_updates_check check (char_length(updates) <= 5000);
