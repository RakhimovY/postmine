
alter table projects
  add column if not exists last_opportunity_find_top_n smallint;
