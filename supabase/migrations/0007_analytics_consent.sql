
create table analytics_consent (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  consent    boolean not null,
  updated_at timestamptz not null default now()
);


alter table analytics_consent enable row level security;

create policy analytics_consent_select on analytics_consent for select
  using (user_id = auth.uid());
create policy analytics_consent_insert on analytics_consent for insert
  with check (user_id = auth.uid());
create policy analytics_consent_update on analytics_consent for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
create policy analytics_consent_delete on analytics_consent for delete
  using (user_id = auth.uid());

