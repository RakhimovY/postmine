import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { POST as rewrite } from '@/app/api/composer/rewrite/route';
import { rewriteComposerText } from '@/lib/composer-rewrite/service';
import { remixComposerPost } from '@/lib/composer-remix/service';
import { generateFeedReply, generateXPostReply, improveFeedReply } from '@/lib/feeds/reply-ai';
import { runWriterRun } from '@/lib/post-studio/runner';
import { mcpStudioCreateTools } from '@/lib/mcp/studio-create-tools';
import { mcpTools } from '@/lib/mcp/tools';
import { recordSpend } from '@/lib/spend/record';
import { readAiAdmissionContext } from '@/lib/ai-credits/entitlements';
import { recordComposerProviderCalls } from '@/lib/composer/charging';
import { finishRun, recordWriterPost } from '@/lib/post-studio/repo';
import { walkXPostChain } from '@/lib/feeds/x-post-chain';

vi.mock('@/lib/auth/extension-server-auth', () => ({ requireExtensionRequestUser: async () => ({ user: { id: 'user' } }) }));
vi.mock('@/lib/ai-action-analytics', () => ({ trackAiAction: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/log', () => ({ logEvent: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
vi.mock('@/lib/analytics-server', () => ({ trackServer: vi.fn() }));
vi.mock('@/lib/services/openai', () => ({ getOpenAIModel: () => ({}) }));
vi.mock('@/lib/services/google', () => ({ getGoogleModel: () => ({}) }));
vi.mock('@/lib/metrics/llm-call-metrics-writer', () => ({ insertLlmCallMetricRow: vi.fn(async () => {}) }));
vi.mock('@/lib/spend/record', () => ({ recordSpend: vi.fn() }));
vi.mock('ai', async (original) => ({
  ...await original(),
  streamText: () => ({
    partialOutputStream: [], output: Promise.resolve({ formatRequest: null, move: 'answer', text: 'Try a smaller draft today.' }),
    usage: Promise.resolve({ inputTokens: 42, outputTokens: 7 }), finishReason: Promise.resolve('stop'),
  }),
}));
vi.mock('@/lib/ai-credits/entitlements', () => ({
  readAiAdmissionContext: vi.fn(async () => ({
    tier: 'free', policyVersion: 'fixture', snapshot: { resources: { ai: { kind: 'metered', availableUnits: 0n } } },
  })),
}));
vi.mock('@/lib/ai-credits/ledger', async (original) => ({ ...await original(),
  createAiCreditLedger: () => ({ reserve: async () => ({ ok: false, error: 'insufficient_balance' }) }),
}));
vi.mock('@/lib/composer/charging', () => ({
  recordComposerProviderCalls: vi.fn(),
  reserveComposerGeneration: async () => { throw new Error('insufficient_balance'); },
}));
const scope = { userId: 'user', workspaceId: 'workspace', projectId: 'project' };
const aiContext = { scope, products: [], sections: { interests: { niches: [] } }, promptFragment: 'Fixture' };
const target = { id: '123', text: 'First draft', authorHandle: 'tester' };
const context = { aiContext, target, ancestors: [], settings: {}, charLimit: 280 };
vi.mock('@/lib/ai-context/context', () => ({
  readAiContext: async () => aiContext, resolveRequestAiContextScope: () => scope, resolveAiContextScope: () => scope,
}));
vi.mock('@/lib/projects/resolve', () => ({ resolveProject: () => scope }));
vi.mock('@/lib/connections/x-connection-view', () => ({ readXConnectionView: async () => ({ externalUserId: '123' }) }));
vi.mock('@/lib/x-analytics/store', async (original) => ({ ...await original(), getOwnPostsByIds: async () => [target] }));
vi.mock('@/lib/feeds/reply-context', () => ({
  collectReplyAiContext: async () => ({ ok: true, context }), readReplyAiEnvironment: async () => context,
}));
vi.mock('@/lib/x-gateway', () => ({ xGateway: {}, createXGateway: () => ({}) }));
vi.mock('@/lib/feeds/x-post-chain', () => ({
  walkXPostChain: vi.fn(async () => ({ ok: true, value: { target, ancestors: [], chain: 'complete' } })),
}));
vi.mock('@/lib/post-studio/repo', () => ({
  claimFirstRun: async () => false, renewRun: async () => true,
  recordWriterPost: vi.fn(async () => true), finishRun: vi.fn(async () => true),
}));
vi.mock('@/lib/post-studio/day', () => ({ resolveStudioDay: () => ({ today: '2026-01-01' }) }));
const rpc = vi.fn(async () => ({ data: { status: 'saved', postId: 'post' } }));
vi.mock('@/lib/services/supabase', () => ({
  createAdminSupabase: () => ({
    rpc, from: () => ({
      insert() { return this; }, update() { return this; }, select() { return this; },
      single: () => ({ data: { id: 'run' } }), eq: () => ({ count: 0 }),
    }),
  }),
}));
vi.mock('@/lib/mcp/audit', () => ({ recordMcpWrite: vi.fn() }));
let claim;
vi.mock('@/lib/mcp/idempotency', async (original) => ({
  ...await original(),
  claimMcpIdempotency: async (args) => {
    if (claim) return { claimed: false, stored: claim };
    claim = args;
    return { claimed: true, claimId: 'claim' };
  },
  settleMcpIdempotency: async (answer) => { claim = { ...claim, ...answer, status: 'done' }; },
}));

const local = 'http://localhost:3004';
const spoof = { ...scope, origin: local, headers: { Origin: local, Host: 'localhost:3004' }, selfHost: true };
const input = { ...spoof, text: target.text, postId: target.id, action: null, directive: 'Shorten', selection: null, mode: 'continue', tone: 'casual' };
const actions = [
  () => rewriteComposerText(input), () => remixComposerPost(input), () => generateFeedReply(scope, input),
  () => improveFeedReply(scope, { ...input, draft: target.text }), () => generateXPostReply(scope, input),
];
const writer = () => runWriterRun({ id: 'run', lease_token: 'lease', posts_target: 1, posts_done: 0, free: false },
  { id: 'writer', user_id: scope.userId, workspace_id: scope.workspaceId, shape: 'free', about: 'topic', topic: 'Testing', keywords: [] });
const create = (scopes = 'read_write') => mcpStudioCreateTools({ ...spoof, scopes, keyId: 'key' })[0];
const args = { brief: 'Testing', idempotencyKey: 'request' };

beforeEach(() => {
  claim = null;
  vi.stubEnv('NEXT_PUBLIC_ORIGIN', local);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54364');
  vi.stubEnv('OPENAI_API_KEY', 'fixture');
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network'); }));
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test('local composer, remix and replies keep validation and record provider spend', async () => {
  for (const action of actions) expect(await action(), action.toString()).toMatchObject({ ok: true, text: 'Try a smaller draft today.' });
  expect(await remixComposerPost({ ...input, text: 'changed' })).toMatchObject({ error: 'source_changed' });
  expect(await rewriteComposerText({ ...input, finalize: () => null })).toMatchObject({ error: 'rewrite_unavailable' });
  expect(recordSpend).toHaveBeenCalledTimes(6);
  expect(recordSpend).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 42, outputTokens: 7, costUsd: expect.any(Number) }));
  expect(readAiAdmissionContext).not.toHaveBeenCalled();
  expect(recordComposerProviderCalls).not.toHaveBeenCalled();
});

test('local writer and MCP keep lease, scope and idempotency without billing', async () => {
  await writer();
  expect(recordWriterPost).toHaveBeenCalledWith(expect.objectContaining({ leaseToken: 'lease', credits: 0 }));
  await expect(create('read').handler(args)).rejects.toMatchObject({ code: 'insufficient_scope' });
  const tool = create();
  const result = await tool.handler(args);
  expect(result).toMatchObject({ saved: 1, creditsSpent: 0, creditsRanOut: false });
  expect(await tool.handler(args)).toEqual(result);
  await expect(tool.handler({ ...args, brief: 'Changed' })).rejects.toMatchObject({ code: 'idempotency_key_reused' });
  expect(rpc).toHaveBeenCalledExactlyOnceWith('selfhost_studio_manual_post_commit', expect.objectContaining({ p_user: scope.userId }));
  expect(recordSpend).toHaveBeenCalledTimes(2);
  expect(readAiAdmissionContext).not.toHaveBeenCalled();
  expect(recordComposerProviderCalls).not.toHaveBeenCalled();
  for (const tool of mcpTools(spoof).filter(({ name }) => ['billing_get', 'credits_get'].includes(name))) {
    expect((await tool.handler({})).message).toContain('Self-hosted');
  }
});

test('missing general provider stops before spend, X reads and saves', async () => {
  vi.stubEnv('OPENAI_API_KEY', '');
  for (const action of actions) expect(await action(), action.toString()).toMatchObject({ ok: false });
  await writer();
  expect(finishRun).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'model_failed' }));
  await expect(create().handler(args)).rejects.toThrow('model_unavailable');
  expect(walkXPostChain).not.toHaveBeenCalled();
  expect(recordSpend).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

test('hosted zero balance ignores local request origin, host and client flag', async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example.org');
  for (const action of actions) expect(await action(), action.toString()).toMatchObject({ error: 'insufficient_credits' });
  await writer();
  expect(finishRun).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'insufficient_credits' }));
  await expect(create().handler(args)).rejects.toMatchObject({ code: 'insufficient_credits' });
  expect(walkXPostChain).not.toHaveBeenCalled();
  expect(recordSpend).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

test('hosted rewrite route rejects a client flag and requires credits despite spoofed headers', async () => {
  vi.stubEnv('NEXT_PUBLIC_ORIGIN', 'https://example.org');
  const request = (fields) => new Request(local + '/api/composer/rewrite', {
    method: 'POST', headers: spoof.headers, body: JSON.stringify({ text: target.text, instruction: 'Shorten', ...fields }),
  });
  expect((await rewrite(request({ selfHost: true }))).status).toBe(400);
  expect((await rewrite(request({}))).status).toBe(402);
  expect(recordSpend).not.toHaveBeenCalled();
});

test('a lost lease saves nothing and a lost commit answer replays the same request', async () => {
  recordWriterPost.mockResolvedValueOnce(false);
  expect(await writer()).toBe('lost');
  expect(finishRun).not.toHaveBeenCalled();
  rpc.mockRejectedValueOnce(new Error('transport')).mockResolvedValueOnce({ data: { status: 'replay', postId: 'post' } });
  expect(await create().handler(args)).toMatchObject({ saved: 1, creditsSpent: 0 });
  expect(rpc.mock.calls[1]).toEqual(rpc.mock.calls[0]);
  expect(recordSpend).toHaveBeenCalledTimes(2);
});

test('hosted manual saves still use the paid RPC and provider ledger', async () => {
  vi.stubEnv('NEXT_PUBLIC_ORIGIN', 'https://example.org');
  readAiAdmissionContext.mockResolvedValueOnce({
    policyVersion: 'hosted-fixture', snapshot: { resources: { ai: { kind: 'metered', availableUnits: 3000000n } } },
  });
  recordComposerProviderCalls.mockResolvedValueOnce(undefined);
  const result = await create().handler({ ...args, count: 2 });
  expect(result).toMatchObject({ saved: 1, creditsSpent: 3, creditsRanOut: true });
  expect(rpc).toHaveBeenCalledExactlyOnceWith('studio_manual_post_commit', expect.objectContaining({
    p_policy_version: 'hosted-fixture', p_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  }));
  expect(recordComposerProviderCalls).toHaveBeenCalledTimes(1);
});

test('local duplicate outputs are saved once, with both attempts measured', async () => {
  const result = await create().handler({ ...args, count: 2 });
  expect(result).toMatchObject({ saved: 1, failed: 1, creditsSpent: 0, creditsRanOut: false });
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(recordSpend).toHaveBeenCalledTimes(2);
  expect(recordComposerProviderCalls).not.toHaveBeenCalled();
});
