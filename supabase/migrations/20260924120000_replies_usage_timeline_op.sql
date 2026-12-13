alter table public.replies_provider_usage
  drop constraint replies_provider_usage_op_check;

alter table public.replies_provider_usage
  add constraint replies_provider_usage_op_check check (op in (
    'advanced_search', 'tweet_replies', 'tweets_by_ids', 'user_last_tweets', 'user_tweet_timeline', 'user_info'
  ));
