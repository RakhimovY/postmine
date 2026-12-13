
alter table public.feeds_provider_usage drop constraint if exists feeds_provider_usage_op_check;
alter table public.feeds_provider_usage add constraint feeds_provider_usage_op_check
  check (op in ('advanced_search', 'user_followers', 'user_followings', 'list_members', 'tweets_by_ids'));
