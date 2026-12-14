// Run with node --import tsx --test selfhost/models.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { transformSync } = require('esbuild');

registerHooks({
  resolve(id, context, next) {
    return next(id === 'server-only' ? 'next/dist/compiled/server-only/empty.js' : id, context);
  },
});

const { generalAiReady } = require('../src/lib/selfhost-jobs');
const { GET } = require('../src/app/api/cron/post-studio-writers/route');
const { chatLanguageModel, CHAT_MODELS } = require('../src/lib/chat/models');
const { KlipyFeed } = require('../src/components/dash/composer/gif/klipy-feed');

test('writers keep due slots and expired leases until general AI returns', async t => {
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = {
    NEXT_PUBLIC_ORIGIN: 'http://localhost:3004', NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54364',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture', CRON_SECRET: 'fixture', SELFHOST_CHAT_OPENAI_KEY: 'chat',
    GOOGLE_GENERATIVE_AI_API_KEY: 'fallback', OPENAI_API_KEY: ' ',
  };
  const calls = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/rest/v1/rpc/studio_writer_claim_due');
    return Response.json([]);
  });
  const tick = () => GET(new Request('http://localhost:3004', { headers: { authorization: 'Bearer fixture' } }));
  assert.equal((await GET(new Request('http://localhost:3004'))).status, 401);
  assert.equal(generalAiReady(), false);
  assert.deepEqual(await (await tick()).json(), { claimed: 0 });
  assert.equal(calls.mock.callCount(), 0);
  delete process.env.SELFHOST_CHAT_OPENAI_KEY;
  process.env.OPENAI_API_KEY = 'primary';
  for (const model of CHAT_MODELS) assert.equal(chatLanguageModel(model), null);
  await tick();
  assert.equal(calls.mock.callCount(), 1);
  delete process.env.OPENAI_API_KEY;
  process.env.NEXT_PUBLIC_ORIGIN = 'https://example.org';
  await tick();
  assert.equal(calls.mock.callCount(), 2);
});

test('only public configuration reaches either GIF picker across setup and removal', async t => {
  const { browserEnvironment, parseExtensionConfiguration } = await import('../extension/build-config.mjs');
  const cwd = mkdtempSync(join(__dirname, '.fixture-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'extension'));
  const read = path => readFileSync(join(cwd, path), 'utf8');
  const write = (path, value) => writeFileSync(join(cwd, path), value, { mode: 0o600 });
  const run = (script, args = [], env = {}, status = 0) => {
    const result = spawnSync(process.execPath, [join(__dirname, script + '.mjs'), ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, status);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-/);
  };
  const add = (provider, field, value, status) => {
    write('input', field + '=' + value);
    run('configure', [provider, '--file', 'input'], {}, status);
  };
  const { parseEnv } = await import('./config.mjs');
  const picker = readFileSync('src/components/dash/composer/gif/gif-picker.tsx', 'utf8');
  const { code } = transformSync(picker, {
    loader: 'tsx', define: { 'process.env.NEXT_PUBLIC_KLIPY_API_KEY': '"POSTMINE_LOCAL_KLIPY_PLACEHOLDER"' },
  });
  const check = key => {
    run('setup');
    const config = parseExtensionConfiguration(JSON.parse(read('extension/config.local.json')));
    const browser = browserEnvironment(config);
    assert.equal(browser.NEXT_PUBLIC_KLIPY_API_KEY, key);
    write('public-files', 'chunk.js');
    write('chunk.js', code);
    run('start', [], parseEnv(read('.env.selfhost.local')));
    assert.ok(read('chunk.js').includes('apiKey = ' + JSON.stringify(key ?? '')));
    assert.doesNotMatch(read('chunk.js'), /fixture-private/);
    assert.doesNotMatch(JSON.stringify({ config, browser }), /fixture-private/);
    const request = t.mock.fn(async () => Response.json({}));
    let state;
    new KlipyFeed(browser.NEXT_PUBLIC_KLIPY_API_KEY, next => { state = next; }, request).start('');
    assert.equal(request.mock.callCount(), key ? 1 : 0);
    if (!key) assert.equal(state.error, 'missing_key');
  };
  run('setup');
  add('publish', 'SELFHOST_X_PUBLISH_ENABLED', '1');
  add('openai', 'SELFHOST_CHAT_OPENAI_KEY', 'fixture-private-chat');
  const initial = read('.env.selfhost.local');
  add('ai-openai', 'OPENAI_API_KEY', 'fixture-private-primary');
  add('ai-google', 'GOOGLE_GENERATIVE_AI_API_KEY', 'fixture-private-fallback');
  check(undefined);
  add('klipy', 'NEXT_PUBLIC_KLIPY_API_KEY', 'fixture-private-primary', 1);
  add('klipy', 'NEXT_PUBLIC_KLIPY_API_KEY', 'fixture-public');
  check('fixture-public');
  for (const name of ['klipy', 'ai-google', 'ai-openai']) run('configure', [name, '--remove']);
  check(undefined);
  assert.ok(read('.env.selfhost.local') === initial);
});
