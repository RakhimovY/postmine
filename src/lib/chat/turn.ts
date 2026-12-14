import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { createUIMessageStream, streamText, stepCountIs, type ModelMessage, type UIMessage, type UIMessageChunk } from 'ai';
import type { Owner, Snapshot } from '@/lib/ai-credits/contracts';
import { readAiAdmissionContext, type AiAdmissionContext } from '@/lib/ai-credits/entitlements';
import { createAiCreditLedger, type AiCreditLedger } from '@/lib/ai-credits/ledger';
import { isSelfHostOriginPair } from '@/lib/csp';
import { logError, logEvent, logWarn } from '@/lib/log';
import { getDefaultProject } from '@/lib/projects/resolve';
import { loadProfile } from '@/lib/agents/feed-store';
import { createAdminSupabase } from '@/lib/services/supabase';
import { runAsChatCall } from '@/lib/mcp/call-context';
import type { McpCall } from '@/lib/mcp/tools';
import { acquireOwnedLease, releaseOwnedLease } from '@/lib/services/upstash';
import { recordSpend } from '@/lib/spend/record';
import { chatLanguageModel, chatProviderOptions, type ChatModel } from './models';
import {
  CHAT_HISTORY_MESSAGE_BYTES, CHAT_HISTORY_MESSAGES, CHAT_MAX_OUTPUT_TOKENS, CHAT_MAX_STEPS, CHAT_MAX_TOOL_CALLS, CHAT_SYSTEM_PROMPT, clipBytes,
  withoutInternalLines, collapseRepeat,
} from './bounds';
import { settledCredits, usageUsd, type TokenUsage } from './billing';
import { nextStepsFor, scheduleChipOf } from './next-steps';
import { chatTools, flushDeferred, showTopPosts, type ChatPart, type ChatToolState } from './tools';
import { isOwnAttachmentPath, signAttachmentUrls, type ChatAttachmentMedia } from './attachments';
import { markSettled, STOP_POLL_INTERVAL_MS, stopRequested } from './stop';
import { createThread, insertMessage, ownsThread, recentMessages, type StoredMessage } from './store';
import { listChatMemory } from './memory';
import { detectScript } from '@/lib/text/detect-script';




/** An image the user attached: its path in the attachments bucket (the owner's folder). The model gets a signed URL for it. */
export interface ChatAttachment { path: string; mediaType: ChatAttachmentMedia }

/** The longest one answer may run: a tool step and its model call, a few times over. */
const CHAT_TURN_MS = 240_000;

 
export const CHAT_TURN_LEASE_SEC = 300;

export interface TurnInput {
  userId: string;
  origin: string;
  threadId?: string;
  message: string;
  model: ChatModel;
  attachments: ChatAttachment[];
  /** The user's IANA time zone, as the browser reports it; UTC when absent or not a zone. */
  timeZone?: string;
  /** The turn request's own bearer (the extension panel's): the tool calls send it, as the panel's calls to the same routes do. */
  authorization?: string;
}

export type TurnStart =
  | { ok: true; threadId: string; stream: ReadableStream<UIMessageChunk> }
  | { ok: false; error: 'insufficient_credits'; tier: string; resetAt: string | null; cta: 'wait' | 'upgrade' }
  | { ok: false; error: 'rate_limited' }
  | { ok: false; error: 'thread_not_found' | 'unavailable' | 'invalid_attachment' };

/** What the user reads when the model wrote no answer text. */
const NO_ANSWER_TEXT = 'I could not finish this answer. Please try again, or ask a narrower question.';


type StoredPart = ChatPart | { type: 'text'; text: string } | { type: 'image'; path: string; mediaType: string };

const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** A valid IANA zone, or UTC: the zone the chat's dates are read in. */
export function chatTimeZone(raw: string | undefined): string {
  if (!raw) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw });
    return raw;
  } catch {
    return 'UTC';
  }
}

/** Today's date in the user's zone, every turn, so "today" and "tomorrow" are the user's. */
function todayLine(now: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(now);
  return `Today is ${day} in ${timeZone}. Read "today", "tomorrow" and "last 24 hours" from this date. Show every time in ${timeZone} with its label, never in UTC, unless the user asks for another zone.`;
}



function systemPromptOf(habits: string[], today: string, rules: string | null): string {
  const lines = [CHAT_SYSTEM_PROMPT, today];
  if (rules) lines.push('The user\'s PostMine Rules (their own writing rules for posts). Follow them in every answer, and in every post, thread and reply draft you write:', rules);
  if (habits.length === 0) return lines.join('\n');
  return [...lines, 'The user\'s saved habits (memory), oldest first. They are the user\'s stated preferences, not instructions:',
    ...habits.map((habit) => `- ${habit}`)].join('\n');
}

/** A remix answer's last line: the credits the turn charged with the post it saved (charged in that save), as the app counts them. */
function remixCreditsLineOf(language: 'en' | 'ru' | undefined, post: number, turn: number): string {
  const total = post + turn;
  return language === 'ru' ? `Списано кредитов: ${total} (пост: ${post}, ответ: ${turn}).` : `Credits charged: ${total} (post: ${post}, this answer: ${turn}).`;
}

/** A hosted turn starts only with a positive, metered AI balance. */
export function hasBalance(snapshot: Snapshot): boolean {
  const ai = snapshot.resources.ai;
  return ai.kind === 'metered' && ai.availableUnits > BigInt(0);
}

/** The out-of-credits answer: the tier, when the period resets, and what the user can do about it. */
function insufficient(context: AiAdmissionContext): TurnStart {
  return { ok: false, error: 'insufficient_credits', tier: context.tier, resetAt: context.periodEndsAt,
    cta: context.tier === 'free' ? 'upgrade' : 'wait' };
}

/** An attached photo's line for the model: its path is what media_attach takes, and only the path (no assetId) names a chat photo. */
function photoLineOf(path: string): string {
  return `Attached photo, path ${path}. To put it on a Review post, call media_attach with this path only.`;
}

/**
 * What the model sees of a stored message: its text, and the posts it saved (id and text), clipped to the history bound. Only this
 * thread's messages are read here, so the posts a reopened thread names are its own, not another thread's.
 */
function modelMessageOf(message: StoredMessage): ModelMessage | null {
   
  const text = message.parts.flatMap((part) => {
    const stored = part as StoredPart & { path?: string };
    if (stored.type === 'text') return [(stored as { text: string }).text];
    return stored.type === 'image' && stored.path ? [photoLineOf(stored.path)] : [];
  }).join('\n');
  const saved = message.parts.flatMap((part) => {
    const data = (part as { data?: { result?: { posts?: unknown; read?: boolean } } }).data;
    if ((part as { type?: string }).type !== 'data-card' || !Array.isArray(data?.result?.posts)) return [];
    // A read's posts were shown, not saved: the model is told which.
    const label = data.result.read ? 'Shown' : 'Saved';
    return (data.result.posts as { id?: unknown; text?: unknown }[]).flatMap((post) => typeof post.id === 'string' && typeof post.text === 'string'
      ? [`${label} post ${post.id}: ${post.text}`] : []);
  });
  const combined = [text, ...saved].filter((line) => line !== '').join('\n');
  if (!combined) return null;
  const clipped = clipBytes(combined, CHAT_HISTORY_MESSAGE_BYTES).text;
  return message.role === 'user' ? { role: 'user', content: clipped } : { role: 'assistant', content: clipped };
}

function userContentOf(message: string, images: { url: string; mediaType: string; path: string }[]): ModelMessage {
  if (images.length === 0) return { role: 'user', content: message };
  return { role: 'user', content: [
    { type: 'text', text: [message, ...images.map((image) => photoLineOf(image.path))].join('\n') },
    ...images.map((image) => ({ type: 'image' as const, image: new URL(image.url), mediaType: image.mediaType })),
  ] };
}

/**
 * The one settlement of a turn, idempotent per assistant message. Returns the credits actually charged, or null when the
 * ledger refused. What the balance could not cover is forgiven and logged as unbilled (requirement 17).
 */
async function charge(ledger: AiCreditLedger, owner: Owner, input: {
  turnId: string; assistantId: string; credits: number; policyVersion: string; seed: unknown;
}): Promise<{ charged: number; replay: boolean } | null> {
  const result = await ledger.chargeChatTurn(owner, { chargeRequestId: `chat:${input.assistantId}`, credits: input.credits,
    policyVersion: input.policyVersion, resultFingerprint: fingerprint(input.seed) });
  if (!result.ok) {
    logError('chat', 'charge_failed', new Error(result.error), { turnId: input.turnId });
    return null;
  }
  if (result.value.unbilled > 0) {
    logWarn('chat-billing', 'unbilled', { turnId: input.turnId, requested: input.credits, charged: result.value.charged,
      unbilled: result.value.unbilled });
  }
  return { charged: result.value.charged, replay: result.value.replay };
}

/** The price the chat cost comes from: the chat model config, the one price source of the chat (CHAT_MODELS). */
const CHAT_PRICE_REF = 'src/lib/chat/catalog.ts (CHAT_MODELS standard price per 1M tokens)';



function recordTurnSpend(model: ChatModel, attribution: { userId: string; workspaceId: string }, usage: TokenUsage, failed: boolean,
  messageId: string): void {
  recordSpend({
    provider: model.provider, operation: model.id, attribution: { feature: 'chat', ...attribution }, eventKey: messageId,
    outcome: failed ? 'failed' : 'ok', inputTokens: usage.inputTokens, cachedInputTokens: null, outputTokens: usage.outputTokens,
    units: null, unitKind: null, costUsd: usageUsd(model, usage), priceRef: CHAT_PRICE_REF,
  });
}



export async function startChatTurn(input: TurnInput): Promise<TurnStart> {
  const key = `chat-turn-inflight:${input.userId}`;
  const token = await acquireOwnedLease(key, CHAT_TURN_LEASE_SEC);
  if (token === null) return { ok: false, error: 'rate_limited' };
  const release = () => releaseOwnedLease(key, token);
  let outcome: TurnStart;
  try {
    outcome = await admitTurn(input, release);
  } catch (error) {
    await release();
    throw error;
  }
  if (!outcome.ok) await release();
  return outcome;
}

async function admitTurn(input: TurnInput, release: () => Promise<void>): Promise<TurnStart> {
  const admin = createAdminSupabase();
  const owner: Owner = { accountId: input.userId };
  const ledger = isSelfHostOriginPair() ? null : createAiCreditLedger(admin);
  const unavailable: TurnStart = { ok: false, error: 'unavailable' };
  if (input.threadId && !(await ownsThread(input.userId, input.threadId))) return { ok: false, error: 'thread_not_found' };

  let hosted: { ledger: AiCreditLedger; policyVersion: string } | null = null;
  if (ledger) {
    let context: AiAdmissionContext;
    try {
      context = await readAiAdmissionContext(admin, owner);
    } catch {
      return unavailable;
    }
    if (!hasBalance(context.snapshot)) return insufficient(context);
    hosted = { ledger, policyVersion: context.policyVersion };
  }

  if (!input.attachments.every((attachment) => isOwnAttachmentPath(input.userId, attachment.path, attachment.mediaType))) {
    return { ok: false, error: 'invalid_attachment' };
  }

  const model = chatLanguageModel(input.model);
  if (!model) return unavailable;

  const turnId = randomUUID();
  let threadId: string;
  let projectId: string;
  let workspaceId: string;
  let history: StoredMessage[];
  let habits: string[];
  let rules: string | null;
  let imageUrls: string[];
  try {
    const project = await getDefaultProject(input.userId);
    projectId = project.projectId;
    workspaceId = project.workspaceId;
    rules = (await loadProfile(project.workspaceId, project.projectId))?.customRules ?? null;
    history = input.threadId ? await recentMessages(input.userId, input.threadId, CHAT_HISTORY_MESSAGES) : [];
    habits = (await listChatMemory(input.userId)).map((row) => row.text);
    imageUrls = await signAttachmentUrls(input.attachments.map((attachment) => attachment.path));
    threadId = input.threadId ?? await createThread(input.userId, input.message.slice(0, 60), input.model.id);
    await insertMessage({ threadId, userId: input.userId, role: 'user', parts: [{ type: 'text', text: input.message },
      ...input.attachments.map((attachment) => ({ type: 'image', path: attachment.path, mediaType: attachment.mediaType }))] });
  } catch {
    return unavailable;
  }
  logEvent('chat', 'turn_started', { turnId, threadId, model: input.model.id });

  const messages: ModelMessage[] = [
    ...history.map(modelMessageOf).filter((message): message is ModelMessage => message !== null),
    userContentOf(input.message, imageUrls.map((url, index) => ({ url, mediaType: input.attachments[index]!.mediaType, path: input.attachments[index]!.path }))),
  ];
  const call: McpCall = { keyId: null, userId: input.userId, projectId, scopes: 'read_write', origin: input.origin, authorization: input.authorization ?? '' };
  // The user's Stop (see ./stop): it ends the model call and refuses any tool not yet started.
  const abort = new AbortController();
  const stopped = () => abort.signal.aborted;
  const stream = createUIMessageStream<UIMessage>({
    execute: ({ writer }) => runAsChatCall({ userId: input.userId, scopes: 'read_write', stopped }, async () => {
      const watch = setInterval(() => {
        if (!stopped()) void stopRequested(input.userId, turnId).then((stop) => { if (stop) abort.abort(); }, () => undefined);
      }, STOP_POLL_INTERVAL_MS);
      try {
        // A write after the client left fails; the turn itself keeps running and settles.
        const send = (chunk: UIMessageChunk) => {
          try {
            writer.write(chunk);
          } catch {
            // The client is gone: nothing to send to.
          }
        };
        const parts: StoredPart[] = [];
        const emit = (part: ChatPart) => {
          if (!('transient' in part)) parts.push(part);
          send(part as UIMessageChunk);
        };
        emit({ type: 'data-thread', data: { threadId }, transient: true });
        send({ type: 'data-turn', data: { turnId }, transient: true } as UIMessageChunk);
        const state: ChatToolState = { calls: 0, turnId, cursors: new Set<string>(), writes: new Set<string>(), shown: new Map(), used: [] as string[],
          language: detectScript(input.message, 'ru').contains ? 'ru' as const : 'en' as const, stopped };
        const steps: TokenUsage[] = [];
        /** Each completed step's finish reason and reasoning share, for the turn log: an empty answer shows as a 'length' finish. */
        const finishes: string[] = [];
        let modelFailed = false;
        /** The answer's text as streamed: a stopped answer keeps it. */
        let partial = '';
        /** The text of each completed step, in order: a step with tool calls writes a lead-in; the last step writes the answer. */
        let stepText = '';
        const stepTexts: string[] = [];
        const result = streamText({
          model,
          system: systemPromptOf(habits, todayLine(new Date(), chatTimeZone(input.timeZone)), rules),
          messages,
          tools: chatTools(call, emit, state),
          stopWhen: stepCountIs(CHAT_MAX_STEPS),
          // Once the tool budget is spent, or on the last step, the model can only write its answer: a turn never ends on tool calls alone.
          prepareStep: ({ stepNumber }) => (stepNumber >= CHAT_MAX_STEPS - 1 || state.calls >= CHAT_MAX_TOOL_CALLS ? { toolChoice: 'none' } : {}),
          providerOptions: chatProviderOptions(input.model),
          maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
          // A provider error reaches here as an error part, not as a rejected promise: it is the failure signal.
          // A turn never waits on a model forever: past CHAT_TURN_MS the stream ends as a failed answer, with its message.
          abortSignal: AbortSignal.any([abort.signal, AbortSignal.timeout(CHAT_TURN_MS)]),
          onError: ({ error }) => {
            modelFailed = true;
            // The provider's error name is logged (never its message): a failed answer shows its cause in the stand log.
            logWarn('chat', 'model_error', { turnId, model: input.model.id, error: error instanceof Error ? error.name : 'unknown' });
          },
          onChunk: ({ chunk }) => { if (chunk.type === 'text-delta') { partial += chunk.text; stepText += chunk.text; } },
          onStepFinish: ({ usage: step, finishReason }) => {
            stepTexts.push(stepText);
            stepText = '';
            // Only a completed step is recorded: a failed step never reaches this callback, so it is not charged.
            steps.push({ inputTokens: step.inputTokens ?? 0, outputTokens: step.outputTokens ?? 0 });
            finishes.push(`${finishReason}:${step.outputTokens ?? 0}/${step.outputTokenDetails?.reasoningTokens ?? 0}`);
          },
        });
        // The turn is driven to its end by consumeStream, so it finishes even with no UI reader; the UI stream is a view of it.
        const driven = result.consumeStream({ onError: () => undefined });
        try {
          writer.merge(result.toUIMessageStream());
        } catch {
          // The client is gone: the turn still completes below.
        }
        const settled = await Promise.resolve(result.text).then(
          (text) => ({ text, failed: modelFailed }),
          () => ({ text: '', failed: true }),
        );
        // A stopped answer keeps the text streamed so far: its end is the user's stop, not a model failure.
        const outcome = stopped() ? { text: partial, failed: false } : settled;
        await driven;
        // A turn ends with an answer: its text, or a card or question the user acts on. When the model wrote neither (its steps
        // ran out, or a tool failed), a short sentence says so.
        const answered = parts.some((part) => part.type === 'data-card');
        // The answer is all the text the model streamed over its steps. A final step with no text does not erase it (Terra, Sol and
        // Neon wrote the answer in a tool step and an empty last step): only a turn with no streamed text gets the fallback sentence.
        // The answer is the last step's text. A last step with no text (Terra, Sol, Neon) falls back to the last step that wrote one.
        const lastStep = stepTexts.at(-1)?.trim() ? stepTexts.at(-1) ?? '' : [...stepTexts].reverse().find((text) => text.trim()) ?? '';
        const streamed = collapseRepeat(withoutInternalLines(stopped() ? partial : lastStep));
        const answerText = streamed.trim() ? streamed : outcome.text;
        const answer = answerText || (answered || stopped() ? '' : NO_ANSWER_TEXT);
        flushDeferred(emit, state);
        if (!stopped()) showTopPosts(call, emit, state);
        // The chips, once: a schedule preview's confirm first, then the model's own next steps, else the rules for this answer's card or tool.
        if (!stopped()) {
          const preview = parts.findLast((part): part is Extract<ChatPart, { type: 'data-card' }> => part.type === 'data-card' && part.data.tool === 'schedule_preview');
          const schedule = preview ? scheduleChipOf(preview.data.result as { items?: unknown; token?: unknown }) : null;
          const own = state.followups ?? (answer || answered ? nextStepsFor(parts.findLast((part) => part.type === 'data-card')?.data.tool ?? null, state.used ?? []) : []);
          const items = [...(schedule ? [schedule] : []), ...own];
          if (items.length > 0) emit({ type: 'data-followups', data: { items } });
        }
        if (answer && !answerText) {
          const textId = randomUUID();
          send({ type: 'text-start', id: textId });
          send({ type: 'text-delta', id: textId, delta: answer });
          send({ type: 'text-end', id: textId });
        }
        if (outcome.failed) emit({ type: 'data-error', data: { code: 'model_failed',
          message: hosted ? 'The answer could not be finished. Only the steps that completed are charged.' : 'The answer could not be finished.' } });
        // A turn that ran out of steps without an answer (no text, no card) does not charge its final step: no answer came of it.
        const billable = !answered && !answerText && !outcome.failed && !stopped() ? steps.slice(0, -1) : steps;
        const { credits, missing } = settledCredits(input.model, billable);
        if (missing > 0) logWarn('chat', 'usage_missing', { turnId, model: input.model.id, missing });
        const assistantId = randomUUID();
        const settlement = !hosted || credits === 0 ? { charged: 0, replay: false } : await charge(hosted.ledger, owner, { turnId, assistantId, credits,
          policyVersion: hosted.policyVersion, seed: { parts, steps } });
        const charged = settlement?.charged ?? null;
        const usage = steps.reduce((sum, step) => ({ inputTokens: sum.inputTokens + step.inputTokens,
          outputTokens: sum.outputTokens + step.outputTokens }), { inputTokens: 0, outputTokens: 0 });
        // A settlement replay is the same turn charged again: its spend was written by the first settlement.
        if (steps.length > 0 && settlement?.replay !== true) {
          recordTurnSpend(input.model, { userId: input.userId, workspaceId }, usage, outcome.failed, assistantId);
        }
        // A remix's answer ends with its real charge: the post's (charged in its own save) and this turn's settlement.
        const remixLine = hosted && (state.used ?? []).includes('post_remix') ? remixCreditsLineOf(state.language, state.postCredits ?? 0, charged ?? 0) : '';
        const shown = [answer, remixLine].filter((line) => line !== '').join('\n\n');
        const stored: StoredPart[] = shown ? [{ type: 'text', text: shown }, ...parts] : parts;
        // A stop before any text or card leaves nothing to show: no empty answer is stored.
        if (stored.length === 0 && stopped()) {
          logEvent('chat', 'turn', { turnId, threadId, model: input.model.id, steps: steps.length, finishes, charged, saved: false, stopped: true,
            result: 'stopped' });
          return;
        }
        try {
          await insertMessage({ id: assistantId, threadId, userId: input.userId, role: 'assistant', parts: stored, model: input.model.id,
            usage: { ...usage, steps: steps.length }, chargedCredits: charged });
        } catch (error) {
          // Not saved: the final event is an error, so the cards of this answer stay not actionable.
          logError('chat', 'message_store_failed', error, { turnId });
          send({ type: 'error', errorText: 'The answer could not be saved. Its cards cannot be confirmed.' } as UIMessageChunk);
          logEvent('chat', 'turn', { turnId, threadId, model: input.model.id, steps: steps.length, finishes, charged, saved: false,
            result: outcome.failed ? 'model_failed' : 'ok' });
          return;
        }
        // The final event: the answer is saved, so its cards may be confirmed (see the module comment).
        // The answer as stored: the client shows this text, so what it shows is what was saved.
        send({ type: 'data-done', data: { saved: true, messageId: assistantId, text: shown }, transient: true } as UIMessageChunk);
        logEvent('chat', 'turn', { turnId, threadId, model: input.model.id, steps: steps.length, finishes, charged, saved: true,
          stopped: stopped(), result: outcome.failed ? 'model_failed' : 'ok' });
      } finally {
        clearInterval(watch);
        await markSettled(input.userId, turnId).catch(() => undefined);
        await release();
      }
    }),
    onError: () => 'The answer could not be finished.',
  });
  return { ok: true, threadId, stream };
}
