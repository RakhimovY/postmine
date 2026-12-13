
alter table public.studio_author_posts add column kept_at timestamptz;

create or replace function public.studio_run_record_author(p_run uuid, p_token uuid, p_now timestamptz,
  p_author jsonb, p_posts jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_writer uuid;
  v_author text := p_author->>'userId';
begin
  select writer_id into v_writer from public.studio_runs
    where id = p_run and status = 'running' and lease_token = p_token for update;
  if not found then return false; end if;
  update public.studio_runs set lease_until = p_now + interval '10 minutes',
      authors_refreshed = case when v_author = any(authors_refreshed) then authors_refreshed
        else array_append(authors_refreshed, v_author) end
    where id = p_run;
  update public.studio_writers set authors = (select jsonb_agg(case when e->>'userId' = v_author then e || p_author
      else e end) from jsonb_array_elements(authors) as e)
    where id = v_writer and authors is not null;
  insert into public.studio_author_posts (writer_id, author_id, author_handle, post_id, text, views, likes, posted_at, is_thread, fetched_at)
    select distinct on (t.post_id) v_writer, v_author, p_author->>'handle', t.post_id, t.text, t.views, t.likes, t.posted_at,
      t.is_thread, p_now
    from jsonb_to_recordset(p_posts) as t(post_id text, text text, views int, likes int, posted_at timestamptz, is_thread boolean)
    order by t.post_id
    on conflict (writer_id, post_id) do update set views = excluded.views, likes = excluded.likes, fetched_at = excluded.fetched_at;
  return true;
end $$;
