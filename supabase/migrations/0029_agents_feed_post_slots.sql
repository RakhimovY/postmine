
alter table agents_feed
  add column if not exists slot_index integer;

update agents_feed
  set slot_index = 0
  where type = 'post' and slot_index is null;

update agents_feed
  set slot_index = 0
  where type = 'post' and slot_index < 0;

update agents_feed
  set slot_index = 1
  where type = 'post' and slot_index > 1;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'agents_feed_post_slot_index_required'
  ) then
    alter table agents_feed
      add constraint agents_feed_post_slot_index_required
      check (type <> 'post' or slot_index is not null);
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'agents_feed_post_slot_index_supported'
  ) then
    alter table agents_feed
      add constraint agents_feed_post_slot_index_supported
      check (type <> 'post' or slot_index in (0, 1));
  end if;
end $$;

drop index if exists agents_feed_project_one_current_post;

create unique index if not exists agents_feed_project_current_post_slot
  on agents_feed (project_id, platform, slot_index)
  where type = 'post' and status = 'current';

create index if not exists agents_feed_project_post_slot_created
  on agents_feed (project_id, platform, slot_index, created_at desc)
  where type = 'post';
