alter table public.agents_feed
  add column if not exists direction text;

alter table public.agents_feed
  drop constraint if exists agents_feed_direction_supported;

alter table public.agents_feed
  add constraint agents_feed_direction_supported
  check (
    direction is null or direction in (
      'build_in_public',
      'audience_pains',
      'expertise',
      'product',
      'cases_results',
      'trends_opinions'
    )
  );

update public.agents_feed
set status = 'dismissed'
where type = 'post'
  and status = 'current'
  and platform <> 'x';

update public.agents_feed
set status = 'dismissed'
where type = 'post'
  and status = 'current'
  and (
    angle is null
    or angle not in (
      'pain_point',
      'feature_benefit',
      'founder_story',
      'industry_observation',
      'comparison',
      'how_it_works'
    )
  );

update public.agents_feed
set direction = case angle
  when 'pain_point' then 'audience_pains'
  when 'feature_benefit' then 'product'
  when 'founder_story' then 'build_in_public'
  when 'industry_observation' then 'trends_opinions'
  when 'comparison' then 'cases_results'
  when 'how_it_works' then 'expertise'
end
where type = 'post'
  and status = 'current'
  and platform = 'x';

drop index if exists public.agents_feed_project_current_post_slot;

with ranked as (
  select id,
    row_number() over (
      partition by project_id, direction
      order by created_at, id
    ) as direction_rank
  from public.agents_feed
  where type = 'post'
    and status = 'current'
    and platform = 'x'
)
update public.agents_feed as feed
set status = 'dismissed'
from ranked
where feed.id = ranked.id
  and ranked.direction_rank > 3;

with ranked as (
  select id,
    row_number() over (
      partition by project_id, direction
      order by created_at, id
    ) - 1 as slot_index
  from public.agents_feed
  where type = 'post'
    and status = 'current'
    and platform = 'x'
)
update public.agents_feed as feed
set slot_index = ranked.slot_index
from ranked
where feed.id = ranked.id;

create unique index agents_feed_project_current_post_direction_slot
  on public.agents_feed (project_id, direction, slot_index)
  where type = 'post' and status = 'current';

alter table public.agents_feed
  drop constraint if exists agents_feed_post_slot_index_supported;

alter table public.agents_feed
  add constraint agents_feed_post_slot_index_supported
  check (
    type <> 'post'
    or status <> 'current'
    or (direction is not null and slot_index between 0 and 2)
  );
