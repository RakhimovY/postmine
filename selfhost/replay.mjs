import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Data-only repairs for existing installations, then the library import and
// its approval list. The later deck migration adds author_x_id independently.
const excluded = new Set(['0035', '0036', '0052', '20261007110000', '20261007140000', '20261105110000', '20261105150000']);
const budgetDigest = '4b72dda0596729840f959aaddc17abd926198ce34521c8f13695bdba5871a5ad';
const accountingDigest = '0b644896b37087ba233994c5ce26e63c337ec70bce36371389ded55f932e8c22';
const boundsDigest = '7d07aa355cf08f473bf42c4fed2c89711bbd11c8f15580fbad42e730d55ca1cd';
const digest = 'b324a642e9fb20a407970cf71e6610c0d3095d13573c9d2ea5eb346bcb93e27d';
const bindingDigest = '2adf30c4009b9c366e471ee8d2a8c21cb5506d9d826b977f4234a5ce21fcd5a1';

// Measured with verify.sql on the pinned images at each supported migration boundary.
const budgetFingerprint = {
  acl: '6:ce52e8644b922ffc1a0058757c6d525a',
  buckets: '3:6693b1a9b5f76edc32ca3d240bca392d',
  columns: '2012:13b3acb50353d43f4e5df5343b8a372b',
  constraints: '1168:a6408fcee318e8ae1939f437e0c27f64',
  enums: '24:faa1827298ac2ea4938f4516e7f590d1',
  envelopes: '96:058195cf55b4567ffe4412100ec09768',
  extensions: '5:e83b14ad6a7fa9f6d32373a947ec9bd7',
  functions: '505:dc86779133730472556e6e42bf231963',
  indexes: '425:d0c714cbe58f11203c8a600650308232',
  policies: '16:f2cfdfb49c2e37b347f353ef809607c4',
  publications: '1:396a36c59f40956a1096ea20c0c376bc',
  rates: '144:6aa56e4f68ee243547aae540436e3229',
  relations: '616:30716c6062915d0218a84bf54f261ed6',
  rls: '159:b435e9d78949fc68a5a56cec365b25e6',
  triggers: '73:39d2c7059cd4bbb781f5c835cf999df5',
  zones: '1196:219be0bdbf8791edb73d9152089e9590',
};
const accountingFingerprint = {
  ...budgetFingerprint,
  columns: '2014:e212f9f2c91ddd6bfa2959c941495e32',
  constraints: '1169:be97bb41aee06b8bac9941c7f59ae4d4',
  functions: '506:6a4e2adac3a73e22daa52b7be5d387db',
  indexes: '426:7bbbf0967b66343a34631fb0a7966f5d',
  relations: '618:262248574437f5672b8874171a10348d',
  triggers: '74:a787afb580a43e8b26c4be4cdb0b3d82',
};
const boundsFingerprint = {
  ...accountingFingerprint,
  functions: '506:e3a6eac0265e23ba3179590159d920ef',
  indexes: '427:40aae0745195d42fac96222801e42a42',
  relations: '619:7e07c17711bd4b4453451b6acc4905b3',
};
const bindingFingerprint = {
  ...boundsFingerprint,
  columns: '2017:b83b61a8428742ba09d6d91e72aa7880',
  constraints: '1173:672c69110b0d1bca06bdee5ace397db4',
  functions: '508:0eed38ac74e43ac5d19c2e11885ce23a',
  indexes: '429:a48b5bab60e63a9a51cf812d2b359823',
  relations: '622:6d6587bfefa69f439dbad8a822e3d7ad',
};

export const currentFingerprint = {
  ...bindingFingerprint,
  functions: '509:c64c2aa5c69d65fec85880f28b20a46e',
};

// The pinned Postgres image already has auth.users. Storage creates its tables on start.
const empty = `to_regnamespace('private') is null
    and not exists (select from pg_tables where schemaname = 'public')
    and not exists (select from auth.users)`;
const installed = pin => `obj_description(to_regnamespace('private'), 'pg_namespace') is not distinct from 'postmine:${pin}'
    and to_regclass('public.workspaces') is not null`;

export const preflightSql = `
select case
  when ${installed(digest)} then 'installed'
  when ${installed(bindingDigest)} then 'previous'
  when ${installed(boundsDigest)} then 'previous'
  when ${installed(accountingDigest)} then 'previous'
  when ${installed(budgetDigest)} then 'previous'
  when ${empty} and not exists (select from pg_tables where schemaname = 'storage') then 'fresh'
  else 'unknown'
end;
`;

function reviewedMigrations(directory) {
  const files = readdirSync(directory).sort()
    .filter(file => file.endsWith('.sql') && !excluded.has(file.split('_')[0]));
  const parts = files.map(file => `-- ${file}\n${readFileSync(join(directory, file), 'utf8').replaceAll('\r\n', '\n')}`);
  const hash = sources => createHash('sha256').update(sources.join('\n')).digest('hex');
  const studio = readFileSync(new URL('./studio.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  if (files.at(-3) !== '20261213100000_x_daily_accounting.sql' ||
      files.at(-2) !== '20261213110000_x_official_read_usd_bounds.sql' ||
      files.at(-1) !== '20261213120000_studio_draft_binding.sql' ||
      hash(parts.slice(0, -3)) !== budgetDigest || hash(parts.slice(0, -2)) !== accountingDigest ||
      hash(parts.slice(0, -1)) !== boundsDigest || hash(parts) !== bindingDigest ||
      createHash('sha256').update(bindingDigest).update(studio).digest('hex') !== digest) {
    throw new Error('Unrecognized local migration set. Review the bootstrap exclusions and pin before starting.');
  }
  return { parts, studio };
}

// These exact files have 55 transaction pairs. Each command owns its outer transaction.
const stripTransactions = sql => sql.replace(/^ *(begin|commit);$/gm, '');

export function bootstrapSql(directory = 'supabase/migrations') {
  // Omit the obsolete worker permits (the pool job is read-only).
  const { parts, studio } = reviewedMigrations(directory);
  const replay = stripTransactions(parts.join('\n'))
    .replace('insert into private.onboarding_pool_permits(slot) select generate_series(1,6);', '');

  return String.raw`
select ${empty}
    and not exists (select from storage.objects)
    and not exists (select from storage.buckets) as fresh,
  ${installed(digest)} as installed
\gset
\if :fresh
begin;
-- Check policy FKs before subsequent files change their table in this transaction.
set constraints all immediate;
${replay}
${studio}
comment on schema private is 'postmine:${digest}';
commit;
\elif :installed
\echo Local schema already installed.
\else
do $$ begin raise exception 'Unknown local database. Restore its matching backup.'; end $$;
\endif
`;
}

function verify(expected) {
  const query = readFileSync(new URL('./verify.sql', import.meta.url), 'utf8').trim().replace(/;$/, '');
  return `
do $verify$
declare
  actual jsonb;
  differences text;
begin
  actual := (${query});
  select string_agg(kind, ', ' order by kind) into differences
    from jsonb_each_text('${JSON.stringify(expected)}'::jsonb) wanted(kind, signature)
    full join jsonb_each_text(actual) observed(kind, signature) using (kind)
    where wanted.signature is distinct from observed.signature;
  if differences is not null then raise exception 'Local schema mismatch: %', differences; end if;
end $verify$;`;
}

export function upgradeSql() {
  const { parts, studio } = reviewedMigrations('supabase/migrations');
  return String.raw`
\set VERBOSITY terse
begin;
select pg_advisory_xact_lock(hashtextextended('postmine:selfhost:upgrade', 0));
select budget, budget or accounting as needs_bounds, budget or accounting or bounds as needs_binding,
       budget or accounting or bounds or binding as previous, installed
from (select ${installed(budgetDigest)} as budget,
             ${installed(accountingDigest)} as accounting,
             ${installed(boundsDigest)} as bounds,
             ${installed(bindingDigest)} as binding,
             ${installed(digest)} as installed) markers
\gset
\if :previous
do $$ begin
  if exists (select from pg_stat_activity
      where usename in ('authenticator','supabase_auth_admin','supabase_storage_admin')) then
    raise exception 'Local services are connected. Stop all writers before upgrading.';
  end if;
end $$;
\if :budget
${verify(budgetFingerprint)}
${stripTransactions(parts.at(-3))}
\endif
\if :needs_bounds
${verify(accountingFingerprint)}
${stripTransactions(parts.at(-2))}
\endif
\if :needs_binding
${verify(boundsFingerprint)}
${stripTransactions(parts.at(-1))}
\endif
${verify(bindingFingerprint)}
${studio}
\elif :installed
\echo Local schema already installed. Checking fingerprint.
\else
do $$ begin raise exception 'Unknown local database. Restore its matching checkout and backup.'; end $$;
\endif
${verify(currentFingerprint)}
\if :previous
comment on schema private is 'postmine:${digest}';
\endif
commit;
`;
}
