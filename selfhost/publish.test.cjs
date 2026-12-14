// Run with node --import tsx --test selfhost/publish.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');

registerHooks({
  resolve(id, context, next) {
    return next(id === 'server-only' ? 'next/dist/compiled/server-only/empty.js' : id, context);
  },
});

const { xGateway } = require('../src/lib/x-gateway');
const { xCreatePost, xUploadMedia, deleteXPost } = require('../src/lib/services/x');
const { runPublishTick } = require('../src/lib/cron/publish');
const { mcpQueueWriteTools } = require('../src/lib/mcp/queue-tools');
const { sendInlineReply } = require('../src/lib/composer/inline-reply');
const { requireXScheduleSend } = require('../src/lib/posts/schedule-service');
const { createEntryResult } = require('../src/lib/composer-drafts/service');
const { extensionApiUrl } = require('../src/lib/auth/extension-api-contract');
const { retryComposerEntry } = require('../src/lib/posts/publish-stored-content');

test('local publishing requires explicit consent and a real web runtime', async (t) => {
  const local = {
    NODE_ENV: 'production', NEXT_PUBLIC_ORIGIN: 'http://localhost:3004',
    NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54364',
    X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'fixture', SELFHOST_X_PUBLISH_ENABLED: '1',
  };
  const credentials = { accessToken: 'fixture' };
  const scope = { feature: 'publish', scopeId: 'fixture' };
  const create = t.mock.method(xGateway, 'createTweet', async () => ({ ok: true, value: { id: '123' } }));
  t.mock.method(xGateway, 'uploadMedia', async () => ({ ok: true, value: '456' }));
  t.mock.method(xGateway, 'deleteTweet', assert.fail);
  const post = (args = { text: 'fixture' }) => xCreatePost(credentials, args, scope);
  const upload = () => xUploadMedia(credentials, Buffer.from('fixture'), undefined, scope);
  const schedule = () => mcpQueueWriteTools({}).find(tool => tool.name === 'schedule_one').description;
  const tick = () => runPublishTick({
    withLock: (_, __, run) => run(), claimDuePosts: async () => ['due'], publish: () => post(),
  });

  const original = process.env;
  t.mock.method(globalThis, 'fetch', assert.fail);
  t.after(() => { process.env = original; });
  for (const change of [
    { SELFHOST_X_PUBLISH_ENABLED: undefined }, { SELFHOST_X_PUBLISH_ENABLED: 'true' },
    { X_CLIENT_ID: '' }, { X_CLIENT_SECRET: '' }, { ADAPTERS_FAKE: '1' },
    { NODE_ENV: 'test' }, { NODE_ENV: 'development' }, { VERCEL_ENV: 'preview' }, { VERCEL_ENV: 'production' },
  ]) {
    process.env = { ...local, ...change };
    assert.throws(requireXScheduleSend, { code: 'X_SEND_DISABLED' });
    await assert.rejects(createEntryResult({}, { forPublish: true }), { code: 'x_send_disabled' });
    await assert.rejects(post(), { code: 'x_send_disabled' });
    await assert.rejects(upload(), { code: 'x_send_disabled' });
    assert.deepEqual(await tick(), { skipped: true });
    assert.match(schedule(), /disabled/);
    assert.equal((await (await sendInlineReply({})).json()).error, 'x_send_disabled');
    assert.equal((await retryComposerEntry({})).error, 'x_send_disabled');
  }
  assert.equal(create.mock.callCount(), 0);

  process.env = local;
  assert.doesNotThrow(requireXScheduleSend);
  assert.doesNotMatch(schedule(), /disabled/);
  const media = await upload();
  assert.equal(media, '456');
  assert.equal((await post({ text: 'reply', reply_to: '789', media_ids: [media] })).id, '123');
  assert.equal(create.mock.calls[0].arguments[0].args.reply_to, '789');
  assert.equal((await tick()).claimed, 1);
  await assert.rejects(deleteXPost(credentials, '123', scope), { code: 'x_delete_disabled_outside_production' });
  assert.equal(create.mock.callCount(), 2);

  process.env = { ...local, SUPABASE_SERVICE_ROLE_KEY: 'fixture' };
  const target = { id: 'target', status: 'failed' };
  globalThis.fetch.mock.mockImplementation(async () => Response.json([{ post_targets: [target] }]));
  const retry = t.mock.fn(async () => ({ targets: [{ ...target, status: 'published' }] }));
  const attempt = () => retryComposerEntry({ postId: 'post' }, { retryTarget: retry });
  assert.equal((await attempt()).status, 'published');
  target.dispatch_state = 'pending';
  assert.equal((await attempt()).error, 'publish_outcome_unknown');
  assert.equal(retry.mock.callCount(), 1);

  process.env = { ...local, NEXT_PUBLIC_ORIGIN: 'https://example.org' };
  assert.match((await post()).id, /^fake-/);
  process.env.VERCEL_ENV = 'preview';
  assert.match((await post()).id, /^fake-/);
  process.env.ADAPTERS_FAKE = '1';
  assert.match((await post()).id, /^18\d+$/);
  assert.equal(create.mock.callCount(), 2);
  delete process.env.ADAPTERS_FAKE;
  process.env.VERCEL_ENV = 'production';
  assert.equal((await post()).id, '123');
  assert.equal(create.mock.callCount(), 3);
});

test('the extension can use the same authenticated composer and reply routes', () => {
  const draft = '/api/composer/drafts/00000000-0000-4000-8000-000000000001';
  for (const path of ['/api/replies/send', '/api/composer/drafts/reschedule', ...[
    'publish/preview', 'publish', 'publish/retry', 'schedule/preview', 'schedule',
  ].map(action => draft + '/' + action)]) {
    assert.ok(extensionApiUrl(path, 'http://localhost:3004', 'POST'));
  }
});
