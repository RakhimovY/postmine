
create function public.spend_report_day() returns date language sql stable security invoker set search_path='' as $$
  select (clock_timestamp() at time zone 'UTC')::date;
$$;
revoke all on function public.spend_report_day() from public,anon,authenticated;
grant execute on function public.spend_report_day() to service_role;
