alter table public.studio_runs drop constraint studio_runs_kind_check;
alter table public.studio_runs add constraint studio_runs_kind_check check (kind in ('daily', 'writer', 'manual'));
alter table public.studio_posts drop constraint studio_posts_about_check;
alter table public.studio_posts add constraint studio_posts_about_check check (about in ('profile', 'product', 'topic'));
