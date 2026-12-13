
alter table public.products add column feed_keywords text[] not null default '{}'
  check (cardinality(feed_keywords) <= 5);

alter table public.feeds add column product_id uuid references public.products (id) on delete set null;
