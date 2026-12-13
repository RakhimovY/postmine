begin;

delete from public.post_targets
where platform <> 'x'::public.platform
   or account_id in (
     select id
     from public.social_accounts
     where platform <> 'x'::public.platform
   );

delete from public.social_accounts
where platform <> 'x'::public.platform;

drop index if exists public.social_accounts_tg_chat_active;

drop table if exists public.telegram_link_tokens cascade;
drop table if exists public.telegram_identities cascade;
drop table if exists public.telegram_promotions cascade;

alter table public.social_accounts
  drop constraint if exists social_accounts_platform_x_only;
alter table public.social_accounts
  add constraint social_accounts_platform_x_only check (platform = 'x'::public.platform);

alter table public.post_targets
  drop constraint if exists post_targets_platform_x_only;
alter table public.post_targets
  add constraint post_targets_platform_x_only check (platform = 'x'::public.platform);

commit;
