begin;

alter table public.spend_events add column event_key text unique;

commit;
