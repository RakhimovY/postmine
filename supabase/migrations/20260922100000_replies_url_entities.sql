create or replace function public.replies_jsonb_url_entity_array(value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(value) = 'array'
    and not exists (
      select 1
        from jsonb_array_elements(value) element
       where jsonb_typeof(element) is distinct from 'object'
          or jsonb_typeof(element->'url') is distinct from 'string'
          or jsonb_typeof(element->'expandedUrl') is distinct from 'string'
          or jsonb_typeof(element->'displayUrl') is distinct from 'string'
    );
$$;

revoke execute on function public.replies_jsonb_url_entity_array(jsonb) from public, anon, authenticated;
grant execute on function public.replies_jsonb_url_entity_array(jsonb) to service_role;

alter table public.replies_posts
  add column url_entities jsonb not null default '[]'::jsonb
    constraint replies_posts_url_entities_shape
      check (public.replies_jsonb_url_entity_array(url_entities));

comment on column public.replies_posts.url_entities is
  'REQ-EN2-URL: provider URL entities from entities.urls ({url, expandedUrl, displayUrl});
   display prefers expandedUrl over the raw t.co and always renders href == visible label.
   Empty array = no stored entities; absence is never invented.';
