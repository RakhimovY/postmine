with app as (
  select oid from pg_namespace where nspname in ('public', 'private')
), definitions(kind, item) as (
  select 'relations', jsonb_build_array(oid::regclass, relkind, relowner::regrole, relacl, relrowsecurity, relforcerowsecurity)
    from pg_class where relnamespace in (select oid from app)
      or oid in ('storage.buckets'::regclass, 'storage.objects'::regclass)
  union all
  select 'columns', jsonb_build_array(attrelid::regclass, attname, attnum, format_type(atttypid, atttypmod),
    attnotnull, attidentity, attgenerated, attacl, pg_get_expr(adbin, adrelid))
    from pg_attribute join pg_class c on c.oid = attrelid
    left join pg_attrdef on adrelid = attrelid and adnum = attnum
    where c.relnamespace in (select oid from app) and c.relkind = 'r' and attnum > 0 and not attisdropped
  union all
  select 'constraints', jsonb_build_array(conrelid::regclass, conname, pg_get_constraintdef(oid))
    from pg_constraint where connamespace in (select oid from app)
  union all
  select 'indexes', to_jsonb(indexdef) from pg_indexes where schemaname in ('public', 'private')
  union all
  select 'enums', jsonb_build_array(enumtypid::regtype, enumsortorder, enumlabel)
    from pg_enum join pg_type t on t.oid = enumtypid where typnamespace in (select oid from app)
  union all
  select 'functions', jsonb_build_array(pg_get_functiondef(oid), proowner::regrole, proacl)
    from pg_proc where pronamespace in (select oid from app)
  union all
  select 'triggers', jsonb_build_array(pg_get_triggerdef(t.oid), tgenabled)
    from pg_trigger t join pg_proc p on p.oid = tgfoid where pronamespace in (select oid from app)
  union all
  select 'rls', to_jsonb(p) from pg_policies p where schemaname in ('public', 'private', 'storage')
  union all
  select 'acl', jsonb_build_array(nspname, nspacl) from pg_namespace where oid in (select oid from app)
  union all
  select 'acl', jsonb_build_array(defaclnamespace::regnamespace, defaclobjtype, defaclacl) from pg_default_acl
    where defaclrole = 'postgres'::regrole and (defaclnamespace = 0 or defaclnamespace in (select oid from app))
  union all
  select 'extensions', jsonb_build_array(extname, extnamespace::regnamespace) from pg_extension
  union all
  select 'publications', jsonb_build_array(pubname, puballtables, pubinsert, pubupdate, pubdelete, pubtruncate) from pg_publication
  union all
  select 'publications', jsonb_build_array(pubname, schemaname, tablename) from pg_publication_tables
  union all
  select 'policies', jsonb_build_array(version, tier, grant_units, interval_kind,
    case when version = 'guest-v2' and effective_at <= created_at then 'at install' else effective_at::text end)
    from public.ai_budget_policies where operator_action_id is null
  union all
  select 'rates', jsonb_build_array(p.version, to_jsonb(r) - 'id' - 'policy_id' - 'created_at')
    from public.ai_budget_rates r join public.ai_budget_policies p on p.id = r.policy_id where p.operator_action_id is null
  union all
  select 'envelopes', jsonb_build_array(p.version, to_jsonb(e) - 'id' - 'policy_id' - 'created_at')
    from public.ai_budget_action_envelopes e join public.ai_budget_policies p on p.id = e.policy_id where p.operator_action_id is null
  union all
  select 'buckets', jsonb_build_array(id, name, public, file_size_limit, allowed_mime_types) from storage.buckets
  union all
  select 'zones', to_jsonb(name) from private.time_zone_names
)
select jsonb_object_agg(kind, signature) from (
  select kind, count(*) || ':' || md5(string_agg(item::text, E'\n' order by item::text collate "C")) signature
  from definitions group by kind
) parts;
