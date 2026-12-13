alter table public.replies_inbox_items
  add column manually_dismissed_at timestamptz;

comment on column public.replies_inbox_items.manually_dismissed_at is
  'REQ-U04: user pressed Done on an external-flow target (manual queue dismissal).
   Evidence fields are intentionally untouched; a confirmed official reply supersedes this in
   the UI. NULL = not dismissed.';
