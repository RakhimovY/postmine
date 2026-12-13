import 'server-only';
import { ZodError } from 'zod';
import type { ChatConfirmTool } from './catalog';
import { runAsChatCall } from '@/lib/mcp/call-context';
import { mcpErrorOf, mcpInvalidArguments } from '@/lib/mcp/errors';
import { principalOf } from '@/lib/mcp/idempotency';
import { mcpRegistry } from '@/lib/mcp/registry';
import type { McpCall } from '@/lib/mcp/tools';
import { logEvent } from '@/lib/log';
import { getDefaultProject } from '@/lib/projects/resolve';
import { rateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { ownsThread, threadHoldsToken } from './store';





export type ConfirmOutcome =
  | { ok: true; result: unknown }
  | { ok: false; status: number; body: { error: string; message?: string; remedy?: string } };

export async function confirmChatPreview(input: {
  userId: string; origin: string; threadId: string; tool: ChatConfirmTool; token: string; authorization?: string;
}): Promise<ConfirmOutcome> {
  const notFound: ConfirmOutcome = { ok: false, status: 404, body: { error: 'not_found' } };
  if (!(await ownsThread(input.userId, input.threadId))) return notFound;
  if (!(await threadHoldsToken(input.userId, input.threadId, input.token))) return notFound;
  let projectId: string;
  try {
    projectId = (await getDefaultProject(input.userId)).projectId;
  } catch {
    return { ok: false, status: 503, body: { error: 'chat_unavailable' } };
  }
  const call: McpCall = { keyId: null, userId: input.userId, projectId, scopes: 'read_write', origin: input.origin, authorization: input.authorization ?? '' };
  const tool = mcpRegistry(call).find((reg) => reg.name === input.tool && reg.kind === 'confirm');
  if (!tool) return notFound;
  const limit = await rateLimit(RATE_LIMITS.mcpKey, `key:${principalOf(call)}`);
  if (!limit.success) return { ok: false, status: 429, body: { error: 'rate_limited' } };
  const started = Date.now();
  try {
    const result = await runAsChatCall({ userId: input.userId, scopes: 'read_write' }, () => tool.handler({ token: input.token }));
    logEvent('chat', 'confirm', { threadId: input.threadId, tool: input.tool, result: 'ok', durationMs: Date.now() - started });
    return { ok: true, result };
  } catch (error) {
    const payload = (error instanceof ZodError ? mcpInvalidArguments(error.issues) : mcpErrorOf(error)).payload();
    logEvent('chat', 'confirm', { threadId: input.threadId, tool: input.tool, result: 'error', code: payload.code });
    return { ok: false, status: 422, body: { error: payload.code, message: payload.message, remedy: payload.remedy } };
  }
}
