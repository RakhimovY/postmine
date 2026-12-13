import { CHAT_CONFIRM_TOOL_OF, type ChatConfirmTool, type ChatModelId } from '@/lib/chat/catalog';
import type { NextStep } from '@/lib/chat/next-steps';
import { refreshPosts } from '../post-studio/studio-lists';




export type ChatCard = { tool: string; result: Record<string, unknown> };
/** A turn that did not finish: the out-of-credits answer (402) or an error code the UI words. */
export type ChatNotice = { kind: 'credits'; cta: 'wait' | 'upgrade' } | { kind: 'error'; code: string };

/** A tool step as the stream reports it: started (no status), then done or failed. */
export type ChatActivity = { tool: string; label: string; status?: 'done' | 'failed' };
export type ChatStep = { tool: string; label: string; state: 'running' | 'done' | 'failed' };

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  cards: ChatCard[];
  followups: NextStep[];
  /** The reply drafts the answer wrote, by post id: each reply box opens with its draft (Home's own draft wins). */
  replyDrafts: Record<string, string>;
  /** The images the user attached, as their URLs: the preview while sending, a signed URL once the thread is read. */
  images: string[];
  notice: ChatNotice | null;
  /** The tool steps of this answer, one line per tool. */
  steps: ChatStep[];
  /** The answer is stored: its cards may be confirmed. Set by the stream's `data-done` (saved) or by a loaded thread. */
  saved: boolean;
  /** The user stopped the answer while it streamed. */
  stopped: boolean;
};

export type ChatThreadSummary = { id: string; title: string; model: string; createdAt: string; updatedAt: string };

/** One chunk of the core's stream: the text, the activity steps, the cards, and the final `data-done`. Other types are ignored. */
export type ChatChunk =
  | { type: 'text-delta'; delta: string }
  | { type: 'data-activity'; data: ChatActivity }
  | { type: 'data-card'; data: ChatCard }
  | { type: 'data-followups'; data: { items: NextStep[] } }
  | { type: 'data-reply-drafts'; data: { drafts: { post_id: string; text: string }[] } }
  | { type: 'data-error'; data: { code: string } }
  | { type: 'data-done'; data: { saved: boolean; text?: string } }
  | { type: 'data-turn'; data: { turnId: string } }
  | { type: 'error'; errorText?: string };

export const emptyChatMessage = (id: string, role: ChatMessage['role'], saved: boolean): ChatMessage => ({
  id, role, text: '', cards: [], followups: [], replyDrafts: {}, images: [], notice: null, steps: [], saved, stopped: false,
});

/** One line per tool: a repeated call of the same tool updates its line, so the latest call decides its state. */
export function upsertStep(steps: ChatStep[], activity: ChatActivity): ChatStep[] {
  const state = activity.status ?? 'running';
  if (!steps.some((step) => step.tool === activity.tool)) return [...steps, { tool: activity.tool, label: activity.label, state }];
  return steps.map((step) => (step.tool === activity.tool ? { ...step, label: activity.label, state } : step));
}

/** The turn ended: a step still running is finished. */
export const settleSteps = (steps: ChatStep[]): ChatStep[] =>
  steps.map((step) => (step.state === 'running' ? { ...step, state: 'done' } : step));

/** Folds one stream chunk into the message. Activity, thread and unknown chunks do not change a message. */
export function applyChunk(message: ChatMessage, chunk: ChatChunk): ChatMessage {
  switch (chunk.type) {
    case 'text-delta':
      return { ...message, text: message.text + chunk.delta };
    case 'data-card':
      return { ...message, cards: [...message.cards, chunk.data] };
    case 'data-followups':
      return { ...message, followups: chunk.data.items };
    case 'data-reply-drafts':
      return { ...message, replyDrafts: { ...message.replyDrafts, ...Object.fromEntries(chunk.data.drafts.map((draft) => [draft.post_id, draft.text])) } };
    case 'data-activity':
      return { ...message, steps: upsertStep(message.steps, chunk.data) };
    case 'data-error':
      return { ...message, notice: { kind: 'error', code: chunk.data.code } };
    case 'error':
      // The answer was not saved: its cards stay not actionable.
      return { ...message, notice: { kind: 'error', code: 'unsaved' }, saved: false };
    case 'data-done':
      // The stored text replaces the streamed one: the answer shown is the answer saved.
      return { ...message, saved: chunk.data.saved === true, ...(typeof chunk.data.text === 'string' ? { text: chunk.data.text } : {}) };
    default:
      return message;
  }
}

type StoredPart = { type: string; text?: string; url?: string; data?: unknown };

/** A stored thread message as the UI shows it: stored answers are saved. */
export function messageFromStored(row: { id: string; role: ChatMessage['role']; parts: unknown[] }): ChatMessage {
  return (row.parts as StoredPart[]).reduce<ChatMessage>((message, part) => {
    if (part.type === 'text') return { ...message, text: message.text + (part.text ?? '') };
    if (part.type === 'image' && part.url) return { ...message, images: [...message.images, part.url] };
    return applyChunk(message, part as ChatChunk);
  }, emptyChatMessage(row.id, row.role, true));
}

/** Reads the `data: <json>` lines of a UI message stream until its end. */
export async function readChatStream(body: ReadableStream<Uint8Array>, onChunk: (chunk: ChatChunk) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const emit = (line: string) => {
    if (line.startsWith('data: ') && line !== 'data: [DONE]') onChunk(JSON.parse(line.slice(6)) as ChatChunk);
  };
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      emit(buffer.slice(0, end).trim());
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) emit(buffer.trim());
}

export type TurnStart =
  | { ok: true; threadId: string; body: ReadableStream<Uint8Array> }
  | { ok: false; status: number; error: string; cta?: 'wait' | 'upgrade' };

/** Starts one turn. A failed start returns its status and error code; a network failure throws. */
/** An attached image, uploaded: its path in the attachments bucket. */
export type ChatAttachmentInput = { path: string; mediaType: string };

/** Uploads one image: a signed upload URL from the server, then the file's bytes straight to it. Throws when either step fails. */
export async function uploadChatAttachment(file: File): Promise<ChatAttachmentInput> {
  const response = await fetch('/api/chat/attachments', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mediaType: file.type, bytes: file.size }),
  });
  const grant = await response.json().catch(() => null) as { path?: string; uploadUrl?: string } | null;
  if (!response.ok || !grant?.path || !grant.uploadUrl) throw new Error('attachment_unavailable');
  const stored = await fetch(grant.uploadUrl, { method: 'PUT', headers: { 'content-type': file.type, 'x-upsert': 'false' }, body: file });
  if (!stored.ok) throw new Error('attachment_upload_failed');
  return { path: grant.path, mediaType: file.type };
}

export async function startChatTurn(input: { threadId: string | null; message: string; model: ChatModelId; attachments: ChatAttachmentInput[] },
  signal: AbortSignal): Promise<TurnStart> {
  const response = await fetch('/api/chat/turn', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...(input.threadId ? { thread_id: input.threadId } : {}), message: input.message, model: input.model,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, attachments: input.attachments }),
    signal,
  });
  if (response.ok && response.body) {
    return { ok: true, threadId: response.headers.get('X-Chat-Thread-Id') ?? input.threadId ?? '', body: response.body };
  }
  const body = await response.json().catch(() => null) as { error?: string; cta?: 'wait' | 'upgrade' } | null;
  return { ok: false, status: response.status, error: body?.error ?? 'chat_unavailable', cta: body?.cta };
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) throw new Error(`${path} ${response.status}`);
  return await response.json() as T;
}

export async function listChatThreads(): Promise<ChatThreadSummary[]> {
  return (await getJson<{ threads: ChatThreadSummary[] }>('/api/chat/threads')).threads;
}

export async function readChatThread(threadId: string): Promise<{ thread: ChatThreadSummary; messages: ChatMessage[] }> {
  const body = await getJson<{ thread: ChatThreadSummary; messages: { id: string; role: ChatMessage['role']; parts: unknown[] }[] }>(
    `/api/chat/threads/${threadId}`);
  return { thread: body.thread, messages: body.messages.map(messageFromStored) };
}

export async function deleteChatThread(threadId: string): Promise<void> {
  const response = await fetch(`/api/chat/threads/${threadId}`, { method: 'DELETE' });
  if (!response.ok) throw new Error(`delete ${response.status}`);
}

/** Stops a running turn. Resolves once the server has stored the turn's answer, so the next message follows it. */
export async function requestChatStop(turnId: string): Promise<void> {
  await fetch('/api/chat/turn/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turn_id: turnId }) });
}

/** Confirms a preview card. Null when the card has no confirm action. */
export function confirmToolOf(card: ChatCard): ChatConfirmTool | null {
  return CHAT_CONFIRM_TOOL_OF[card.tool] ?? null;
}

export async function confirmChatCard(input: { threadId: string; tool: ChatConfirmTool; token: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  const response = await fetch('/api/chat/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ thread_id: input.threadId, tool: input.tool, token: input.token }),
  });
  // Schedule confirms return HTTP 200 with one verdict per post, even when every placement was refused.
  if (response.ok && input.tool === 'schedule_confirm') {
    const body = await response.json().catch(() => null) as { result?: { results?: { code?: string }[] } } | null;
    const rows = body?.result?.results;
    if (Array.isArray(rows) && rows.some((row) => row?.code === 'x_send_disabled')) return { ok: false, error: 'x_send_disabled' };
  }
  // A confirmed change can alter Post Studio's posts (a photo on a Review post): the loaded lists read again.
  if (response.ok) { void refreshPosts(); return { ok: true }; }
  const body = await response.json().catch(() => null) as { error?: string } | null;
  return { ok: false, error: body?.error ?? 'chat_unavailable' };
}
