
alter table public.spend_events drop constraint if exists spend_events_provider_check;
alter table public.spend_events add constraint spend_events_provider_check
  check (provider in ('openai','google','twitterapi','official','typesafe','resend','exa','serper','tavily','jina','firecrawl','scrapecreators'));

alter table public.spend_events drop constraint if exists spend_events_unit_kind_check;
alter table public.spend_events add constraint spend_events_unit_kind_check
  check (unit_kind in ('credit','post_read','user_read','request','request_with_url','email'));

alter table public.x_api_usage drop constraint if exists x_api_usage_check;
alter table public.x_api_usage add constraint x_api_usage_check check ((provider='official' and estimated_credits=0 and op in
  ('oauth_token','oauth_revoke','users_me','tweet_create','media_upload','media_metadata','tweet_delete','bookmarks'))
  or (provider='twitterapi' and op in
  ('advanced_search','tweet_replies','tweets_by_ids','users_by_ids','user_info','user_search','user_tweet_timeline','user_followers','user_followings','list_members','user_mentions')));
