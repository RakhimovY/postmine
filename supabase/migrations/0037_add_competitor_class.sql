
alter table public.project_competitors
  add column if not exists relationship_class text;

do $$ begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'project_competitors_relationship_class_valid'
  ) then
    alter table public.project_competitors
      add constraint project_competitors_relationship_class_valid
      check (
        relationship_class is null
        or relationship_class in (
          'direct_substitute',
          'adjacent_workflow',
          'unrelated_or_namesake'
        )
      );
  end if;
end $$;

comment on column public.project_competitors.relationship_class is
  'Grounded relationship verdict; NULL means legacy/unclassified, never an implicit direct substitute.';
