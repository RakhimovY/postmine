import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { bootstrapSql, preflightSql, upgradeSql } from './replay.mjs';

const [mode, ...extra] = process.argv.slice(2);
if (extra.length || (mode !== undefined && mode !== '--web' && mode !== '--upgrade')) {
  console.error('Usage: node selfhost/db.mjs [--web | --upgrade]');
  process.exit(1);
}
if (!existsSync('.env.selfhost.local')) {
  console.error('Restore .env.selfhost.local or run pnpm selfhost:setup for a new installation.');
  process.exit(1);
}

// Both commands lock the inherited descriptor. Node keeps it open through teardown,
// even across checkouts. Never unlink a lock file while another caller may be waiting.
const project = process.env.COMPOSE_PROJECT_NAME || 'postmine-local';
const lock = openSync(join(homedir(), `.postmine-selfhost-${encodeURIComponent(project)}.lock`),
  constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
if (mode === '--upgrade') console.log('Waiting for exclusive access to the local Compose project.');
execFileSync(process.platform === 'darwin' ? '/usr/bin/lockf' : '/usr/bin/flock', ['3'], {
  stdio: ['ignore', 'ignore', 'inherit', lock],
});
await import('./setup.mjs');
const files = mode ? ['-f', 'selfhost/compose.web.yaml'] : [];
const psql = ['exec', '-T', 'db', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'];

function compose(args, input) {
  return execFileSync('sh', ['selfhost/compose.sh', ...files, ...args], {
    input, encoding: 'utf8', stdio: ['pipe', input || args[0] === 'ps' ? 'pipe' : 'inherit', 'inherit'],
  });
}

function checkDatabaseVolume() {
  const { error, status, stdout } = spawnSync('sh', ['selfhost/compose.sh', 'db-mounts'], { encoding: 'utf8' });
  if (error || status !== 0) {
    console.error('Could not check local database volume mounts. Check the saved Docker context.');
    process.exit(1);
  }
  // Only a single regular db service from this project can be reused on startup.
  const mounts = stdout.trim();
  if (mounts && (mode === '--upgrade' || mounts !== `${project}:db:False`)) {
    console.error('Local database volume is in use. Check for an interrupted upgrade in docs/self-hosting.md.');
    process.exit(1);
  }
}

if (mode === '--upgrade') {
  const sql = upgradeSql();
  // Include one-off containers such as a running backup, even when the services are stopped.
  if (compose(['ps', '--all', '--quiet', '--status', 'running', '--status', 'paused', '--status', 'restarting']).trim()) {
    console.error('Stop all project containers with pnpm selfhost:compose down -t 60 before upgrading.');
    process.exit(1);
  }
  checkDatabaseVolume();
  // Even a failed up may leave resources behind. Never down the operator's project.
  files.push('-f', 'selfhost/compose.upgrade.yaml', '-p', `postmine-upgrade-${randomUUID()}`);
  let result;
  try {
    compose(['up', '-d', '--wait', '--pull', 'never', 'db']);
    result = compose(psql, sql);
  } finally {
    compose(['down', '-t', '60']);
  }
  console.log(result.includes('Local schema already installed.')
    ? 'Local database already current. Fingerprint verified.'
    : 'Local database upgraded. Fingerprint verified.');
  console.log('Start with pnpm selfhost:up or pnpm selfhost:db.');
  process.exit(0);
}

function up(...services) {
  checkDatabaseVolume();
  compose(['up', '-d', '--wait', ...services]);
}

const sql = bootstrapSql();
// Auth and Storage can migrate their own schemas just by starting.
up('db');
const state = compose(psql, preflightSql).trim();
if (state === 'previous') {
  console.error('Previous local database. Run pnpm selfhost:compose down -t 60. Verify a cold backup in fresh volumes before pnpm selfhost:upgrade. See docs/self-hosting.md.');
  process.exit(1);
}
if (state !== 'fresh' && state !== 'installed') {
  console.error('Unknown local database. Restore its matching checkout and backup.');
  process.exit(1);
}
up('auth', 'storage');
if (state === 'fresh') compose(psql, sql);
// Keep sample data out of schema replay. Even a pending or rejected row belongs to the operator.
compose(psql, `
insert into public.post_library_samples
  (x_post_id, author_x_id, author_handle, niche, direction, format, text, status, source)
select 'sample-post-' || slug, 'sample-author-' || slug, 'sample-' || slug,
  niche, direction, format, body, 'approved', 'onboarding'
from (values
  ('design', 'design', 'product', 'before_after',
   'Our empty inbox used to say "No messages". Now it shows the address to forward your first message to.'),
  ('research', 'startups', 'audience_pains', 'question_hook',
   'What did you try before you found us? That question uncovered the spreadsheet we actually compete with.'),
  ('debug', 'software-development', 'expertise', 'motivational_imperative',
   'Save the smallest input that breaks your parser. Turn it into a test before you touch the code.'),
  ('launch', 'build-in-public', 'build_in_public', 'story_arc',
   'I recorded a demo for launch day. Halfway through, I got lost in my own settings. I spent the afternoon deleting options.'),
  ('copy', 'marketing', 'trends_opinions', 'contrarian_take',
   'A longer headline can be quicker to read. Name the task and the reader can skip the rest of the page.'),
  ('tools', 'technology', 'cases', 'observation',
   'The best part of our new search tool is the filter for closed issues. It turns old bug reports into a repair manual.')
) as samples(slug, niche, direction, format, body)
where not exists (select from public.post_library_samples);
`);
if (mode === '--web') {
  up('rest');
  // Kong joins a specific container's network namespace. Replace the pair together.
  up('--no-deps', '--force-recreate', 'web', 'gateway');
} else {
  up('rest', 'gateway');
}
