alter table project_profiles
  add column if not exists niche_slugs text[] not null default '{}';

update project_profiles
set niche_slugs = case category
  when 'SaaS' then '{saas}'::text[]
  when 'Mobile App' then '{productivity}'::text[]
  when 'E-commerce' then '{ecommerce}'::text[]
  when 'Marketplace' then '{marketplaces}'::text[]
  when 'Developer Tool / API' then '{developer_tools}'::text[]
  when 'Open Source' then '{developer_tools}'::text[]
  when 'AI / ML' then '{artificial_intelligence}'::text[]
  when 'Fintech' then '{fintech}'::text[]
  when 'Content / Media' then '{creator_economy}'::text[]
  when 'Productivity' then '{productivity}'::text[]
  when 'Social / Community' then '{social_media}'::text[]
  when 'Agency' then '{startups}'::text[]
  when 'Service' then '{startups}'::text[]
  when 'Education' then '{education}'::text[]
  when 'Health / Wellness' then '{health_wellness}'::text[]
  when 'Hardware' then '{startups}'::text[]
  when 'Browser Extension' then '{startups}'::text[]
  when 'Other' then '{startups}'::text[]
  else '{startups}'::text[]
end
where niche_slugs = '{}';
