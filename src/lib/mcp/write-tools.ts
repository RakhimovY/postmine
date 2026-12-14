import { isSelfHostOriginPair } from '@/lib/csp';
import { z } from 'zod';
import { POST as dailyEnsure } from '@/app/api/post-studio/daily/ensure/route';
import { GET as writersList, POST as writerCreate } from '@/app/api/post-studio/writers/route';
import { PATCH as writerUpdate } from '@/app/api/post-studio/writers/[id]/route';
import { POST as writerRun } from '@/app/api/post-studio/writers/[id]/run/route';
import { PATCH as postPatch } from '@/app/api/post-studio/posts/[postId]/route';
import { GET as feedsList } from '@/app/api/feeds/route';
import { POST as feedsDiscover } from '@/app/api/feeds/discover/route';
import { POST as feedsPeople } from '@/app/api/feeds/people/route';
import { POST as repliesSync } from '@/app/api/replies/sync/route';
import { ComposerDraftError, createEntry } from '@/lib/composer-drafts/service';
import type { ComposerPart } from '@/lib/composer-drafts/contract';
import { readStudioPost } from '@/lib/post-studio/posts';
import { resolveOwnedProject } from '@/lib/projects/resolve';
import { AI_ACTION_PRICES } from '@/lib/ai-credits/quote';
import { writerFields } from '@/lib/post-studio/contract';
import { rateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { xRefreshDailyLeft } from '@/lib/x-read-budget';
import { keyAllows } from './api-contract';
import { currentChatCall } from './call-context';
import { recordMcpWrite, type McpWriteOutcome } from './audit';
import { mcpErrorFromRoute, mcpErrorOf, McpToolError, type McpErrorPayload } from './errors';
import { argsHash, claimMcpIdempotency, principalOf, settleMcpIdempotency, tokenClaimKey } from './idempotency';
import { randomUUID } from 'node:crypto';
import { route, routeAnswer, type McpCall, type McpToolRegistration } from './tools';




/** What a write answered: the response (replayed on the same idempotency key), the ids it touched and its outcome. */
export interface WriteOutput {
  response: unknown;
  targetIds: string[];
  outcome?: McpWriteOutcome;
}

type WriterRow = { id: string; postsPerRun: number } & Record<string, unknown>;
 
type SyncAnswer = { status?: string; cooldownUntil?: string | null; nextAllowedAt?: string | null; manualCooldownUntil?: string | null;
  providerSync?: { nextAllowedAt?: string | null } | null } & Record<string, unknown>;
type PostResult = { id: string; ok: true; status: string } | { id: string; ok: false; code: string; message: string };

const idempotencyKeyShape = z.string().min(1).max(128).optional()
  .describe('Optional. The same key with the same arguments within 24 hours returns the first result; the same key with other arguments is refused.');

/** The writer settings a PATCH carries: everything the writer input schema takes, read back from the writer. */
const WRITER_SETTING_KEYS = ['name', 'icon', 'color', 'about', 'topic', 'shape', 'keywords', 'postsPerRun', 'schedule', 'weekday',
  'time', 'timeZone', 'active', 'authors'] as const;

/** The writer as the list route answers it (its own not_found when the id is not one of the user's live writers). */
async function writerOf(call: McpCall, id: string): Promise<WriterRow> {
  const list = await route(call, writersList, '/api/post-studio/writers') as { items: WriterRow[] };
  const found = list.items.find((writer) => writer.id === id);
  if (!found) throw mcpErrorFromRoute(404, { error: 'not_found' });
  return found;
}

/** The same atomic card binding as Draft in Studio, including on replay. */
async function draftPost(call: McpCall, id: string): Promise<PostResult> {
  try {
    const post = await readStudioPost(call.userId, id);
    if (!post) return { id, ok: false, code: 'not_found', message: 'That post does not exist or is not yours.' };
    const project = await resolveOwnedProject(call.userId, call.projectId);
    const part: ComposerPart = { id: randomUUID(), text: post.text, photos: post.imageAssetIds.map((assetId) => ({ assetId, alt: '' })), gif: null, poll: null, disclosures: { paidPartnership: false, madeWithAi: false } };
    await createEntry({ userId: call.userId, ...project }, { studioPostId: id, parts: [part] });
    return { id, ok: true, status: 'drafted' };
  } catch (error) {
    const mapped = error instanceof ComposerDraftError && error.code === 'stale_revision'
      ? mcpErrorFromRoute(409, { error: 'conflict' }) : mcpErrorOf(error);
    return { id, ok: false, code: mapped.code, message: mapped.message };
  }
}

async function dismissPost(call: McpCall, id: string): Promise<PostResult> {
  try {
    const updated = await route(call, (request) => postPatch(request, { params: Promise.resolve({ postId: id }) }),
      `/api/post-studio/posts/${id}`, {}, { method: 'PATCH', body: { status: 'dismissed' } }) as { status: string };
    return { id, ok: true, status: updated.status };
  } catch (error) {
    const mapped = mcpErrorOf(error);
    return { id, ok: false, code: mapped.code, message: mapped.message };
  }
}

/** The Feeds route a feed refreshes through: people feeds through people, topic feeds through discover (the app's own choice). */
async function feedRefresh(call: McpCall, id: string): Promise<unknown> {
  const list = await route(call, feedsList, '/api/feeds') as { feeds: { id: string; kind: string }[] };
  const found = list.feeds.find((feed) => feed.id === id);
  if (!found) throw mcpErrorFromRoute(404, { error: 'not_found' });
  const handler = found.kind === 'people' ? feedsPeople : feedsDiscover;
  return route(call, handler, found.kind === 'people' ? '/api/feeds/people' : '/api/feeds/discover', {}, { method: 'POST', body: { feedId: id } });
}

 
function laterOf(a: string | null | undefined, b: string | null | undefined): string | null {
  const [later] = [a, b].filter((time): time is string => typeof time === 'string')
    .sort((x, y) => Date.parse(y) - Date.parse(x));
  return later ?? null;
}

/** A stored refusal, replayed as the error it was (its code, message, remedy and details). */
function storedError(payload: unknown): McpToolError {
  const stored = payload as McpErrorPayload;
  return new McpToolError(stored.code, stored.message, stored.remedy, stored.details);
}



export function writeTool<S extends z.ZodRawShape>(call: McpCall, name: string, description: string, input: S,
  run: (args: z.infer<z.ZodObject<S>>, idempotencyKey: string | undefined) => Promise<WriteOutput>,
  targets: (args: z.infer<z.ZodObject<S>>) => string[] = () => [],
  claimToken = false): McpToolRegistration {
   
  const shape = claimToken ? input : { idempotencyKey: idempotencyKeyShape, ...input };
  const schema = z.object(shape);
  return {
    name,
    kind: claimToken ? 'confirm' : 'write',
    description,
    write: true,
    input: shape,
    handler: async (raw) => {
      const parsed = schema.parse(raw) as z.infer<z.ZodObject<S>> & { idempotencyKey?: string };
      const { idempotencyKey: sentKey, ...args } = parsed;
      const idempotencyKey = claimToken ? tokenClaimKey(String((args as Record<string, unknown>).token)) : sentKey;
      const typed = args as z.infer<z.ZodObject<S>>;
      const hash = argsHash(args);
      const audit = (outcome: McpWriteOutcome, targetIds: string[], errorCode?: string) =>
        recordMcpWrite(call, { tool: name, targetIds, outcome, errorCode });
      // A replayed answer is not a new write: its first call already has the audit row.
      let replayed = false;
      try {
        if (!keyAllows(call.scopes, 'write')) {
          throw new McpToolError('insufficient_scope', 'This API key cannot make this change.', 'Create a key with write access in PostMine Account > API keys.');
        }
        if (idempotencyKey === undefined) {
          const output = await run(typed, sentKey);
          await audit(output.outcome ?? 'ok', output.targetIds);
          return output.response;
        }
        const claim = await claimMcpIdempotency({ keyId: call.keyId, userId: call.userId, idempotencyKey, tool: name, argsHash: hash });
        if (!claim.claimed) {
          const { stored } = claim;
          if (stored.tool !== name || stored.argsHash !== hash) {
            throw new McpToolError('idempotency_key_reused', 'This idempotency key was already used for another tool or other arguments.',
              'Use a new idempotencyKey for a new call.');
          }
          if (stored.status === 'in_progress') {
            throw new McpToolError('in_progress', 'The first call with this idempotency key is still running.',
              'Retry in a few seconds with the same idempotencyKey.');
          }
          replayed = true;
          if (stored.outcome === 'error') throw storedError(stored.response);
          return stored.response;
        }
        let output: WriteOutput;
        try {
          output = await run(typed, sentKey);
        } catch (error) {
          await settleMcpIdempotency({ keyId: call.keyId, userId: call.userId, idempotencyKey, claimId: claim.claimId, outcome: 'error', response: mcpErrorOf(error).payload() });
          throw error;
        }
        await settleMcpIdempotency({ keyId: call.keyId, userId: call.userId, idempotencyKey, claimId: claim.claimId, outcome: 'ok', response: output.response });
        await audit(output.outcome ?? 'ok', output.targetIds);
        return output.response;
      } catch (error) {
        if (!replayed) await audit('error', targets(typed), mcpErrorOf(error).code);
        throw error;
      }
    },
  };
}

export function mcpWriteTools(call: McpCall): McpToolRegistration[] {
  return [
    writeTool(call, 'writer_create', 'Create a Post Studio writer. Send the writer settings: name, about (profile, product, topic or authors), shape, postsPerRun (3, 6 or 9), schedule (onDemand, daily or weekly), time, timeZone, active, and the topic, keywords or authors that about needs.',
      writerFields.shape,
      async (args) => {
        const created = await route(call, writerCreate, '/api/post-studio/writers', {}, { method: 'POST', body: args }) as { writer: { id: string } };
        return { response: created, targetIds: [created.writer.id] };
      }),

    writeTool(call, 'writer_update', 'Change a Post Studio writer. Send the writer id and only the fields to change: any writer setting, including authors, schedule and postsPerRun. active false pauses the writer and active true resumes it.',
      { id: z.uuid().describe('Writer id from writers_list.'), ...writerFields.partial().shape },
      async ({ id, ...patch }) => {
        const current = await writerOf(call, id);
        const body = { ...Object.fromEntries(WRITER_SETTING_KEYS.map((key) => [key, current[key]])), ...patch };
        const updated = await route(call, (request) => writerUpdate(request, { params: Promise.resolve({ id }) }),
          `/api/post-studio/writers/${id}`, {}, { method: 'PATCH', body });
        return { response: updated, targetIds: [id] };
      },
      ({ id }) => [id]),

    writeTool(call, 'writer_run', isSelfHostOriginPair()
      ? 'Start a Post Studio writer with your configured provider. Follow it with run_get. At most 10 writer runs per key per hour.'
      : 'Start a Post Studio run for one writer, the same as Run now in the app. The result gives the run id and the price per post (3 AI credits). The run uses credits as it writes each post; when credits run out the run ends, as in the app. Follow the run with run_get. At most 10 writer runs per key per hour.',
      { id: z.uuid().describe('Writer id from writers_list.') },
      async ({ id }) => {
        const limit = await rateLimit(RATE_LIMITS.mcpWriterRun, `key:${principalOf(call)}`);
        if (!limit.success) throw new McpToolError('rate_limited', 'This key has started 10 writer runs this hour.', 'Wait up to an hour, then retry.');
        const started = await route(call, (request) => writerRun(request, { params: Promise.resolve({ id }) }),
          `/api/post-studio/writers/${id}/run`, {}, { method: 'POST' }) as { run: { id: string } };
        // Nothing is read after the run starts: once it has started, its id is always in the result.
        return { response: { run: started.run, creditsPerPost: isSelfHostOriginPair() ? 0 : AI_ACTION_PRICES.postGenerate }, targetIds: [id, started.run.id] };
      },
      ({ id }) => [id]),

    writeTool(call, 'daily_posts_run', isSelfHostOriginPair()
      ? "Start today's Daily batch using your configured provider. Read the posts with studio_posts_list."
      : "Start today's Daily batch: four posts for your account, funded by PostMine (no credits). Returns the batch state: preparing, ready, waiting with a reason, or failed. Read the posts with studio_posts_list.",
      {},
      async () => {
        const batch = await route(call, dailyEnsure, '/api/post-studio/daily/ensure', {}, { method: 'POST', body: {} });
        return { response: batch, targetIds: [] };
      }),

    writeTool(call, 'feeds_refresh', 'Refresh one Feeds feed now, the same run as the Feeds page refresh, and return its first page of posts. It reads X, and each refresh counts toward 50 Feeds refreshes a day, shared with the website. Use a feed id from feeds_list. dailyLimit gives what is left today and when it resets.',
      { feedId: z.string().min(1).max(128).describe('Feed id from feeds_list.') },
      async ({ feedId }) => {
        const page = await feedRefresh(call, feedId) as object;
        return { response: { ...page, dailyLimit: await xRefreshDailyLeft('feeds', call.userId) }, targetIds: [feedId] };
      },
      ({ feedId }) => [feedId]),

    writeTool(call, 'mentions_sync', 'Fetch new X mentions now (the Mentions page sync), only when the user asks to refresh them: mentions_list and mentions_unreplied already answer from stored data. With hours, it fetches the newest mentions back to that many hours ago and stops there (in a chat, hours defaults to 24). Returns the sync status: running, last successful sync and cooldown. It reads X, and each sync counts toward 50 Mentions syncs a day, shared with the website. Within 60 seconds of the last start the cooldown applies: no new sync runs, and cooldownUntil is when the next start is allowed. If the run pauses (status paused), call mentions_sync again after cooldownUntil to continue it; each call uses one more of today\'s Mentions syncs. dailyLimit gives what is left today and when it resets.',
      { hours: z.number().int().min(1).max(168).optional().describe('Sync the newest mentions back to this many hours ago, 1 to 168. Use the window the question asks for (24 for the last day).') },
      async (args) => {
        // A chat question syncs its last day when the model names no window; an MCP client syncs the usual window.
        const hours = args.hours ?? (currentChatCall() ? 24 : undefined);
        const answer = await routeAnswer(call, repliesSync, '/api/replies/sync', {},
          { method: 'POST', body: { reason: 'manual', ...(hours !== undefined ? { windowHours: hours } : {}) } });
         
        // carries the refusal's nextAllowedAt. That is a normal refusal answer, with its cooldown and dailyLimit, not an error.
        // A run that executed and failed never sets providerSync.nextAllowedAt, so it still throws.
        const spacingRefusal = answer.status === 502 && (answer.body as SyncAnswer | null)?.providerSync?.nextAllowedAt != null;
        if ((answer.status < 200 || answer.status > 299) && !spacingRefusal) throw mcpErrorFromRoute(answer.status, answer.body);
        const { manualCooldownUntil, ...status } = answer.body as SyncAnswer;
        const paused = status.status === 'paused';
        return {
          response: {
            ...status,
            cooldownUntil: laterOf(status.cooldownUntil, manualCooldownUntil),
            nextAllowedAt: laterOf(status.nextAllowedAt, manualCooldownUntil),
            dailyLimit: await xRefreshDailyLeft('mentions', call.userId),
            ...(paused ? { resume: 'The sync paused before it finished. Call mentions_sync again after cooldownUntil to continue it; that call uses one more of today\'s Mentions syncs.' } : {}),
          },
          targetIds: [],
        };
      }),

    writeTool(call, 'studio_posts_set', 'Move Post Studio posts to drafted (action draft) or dismissed (action dismiss). Up to 50 ids per call. Each id gets its own result, and some can succeed while others fail. Use post ids from studio_posts_list.',
      { ids: z.array(z.uuid()).min(1).max(50), action: z.enum(['draft', 'dismiss']) },
      async ({ ids, action }) => {
        const results = await Promise.all(ids.map((id) => (action === 'draft' ? draftPost(call, id) : dismissPost(call, id))));
        const succeeded = results.filter((result) => result.ok).length;
        const outcome: McpWriteOutcome = succeeded === 0 ? 'error' : succeeded === ids.length ? 'ok' : 'partial';
        return { response: { action, succeeded, failed: ids.length - succeeded, results }, targetIds: ids, outcome };
      },
      ({ ids }) => ids),
  ];
}
