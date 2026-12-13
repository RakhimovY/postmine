begin;

alter table public.webhook_events
  add column completed_at timestamptz;

update public.webhook_events
set completed_at = received_at
where completed_at is null;

commit;
