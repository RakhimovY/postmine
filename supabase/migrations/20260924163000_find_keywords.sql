alter table public.project_profiles
  add column find_keywords text[] not null default '{}',
  add constraint project_profiles_find_keywords_limit check (cardinality(find_keywords) <= 20);
