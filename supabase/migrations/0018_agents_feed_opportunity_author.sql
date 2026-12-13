
ALTER TABLE agents_feed
  ADD COLUMN IF NOT EXISTS author_name       text,
  ADD COLUMN IF NOT EXISTS author_avatar_url  text,
  ADD COLUMN IF NOT EXISTS author_verified    boolean,
  ADD COLUMN IF NOT EXISTS like_count         bigint,
  ADD COLUMN IF NOT EXISTS reply_count        bigint,
  ADD COLUMN IF NOT EXISTS repost_count       bigint,
  ADD COLUMN IF NOT EXISTS view_count         bigint;
