
alter table agents_feed
  drop constraint if exists agents_feed_post_slot_index_supported;

alter table agents_feed
  add constraint agents_feed_post_slot_index_supported
  check (type <> 'post' or slot_index between 0 and 5);
