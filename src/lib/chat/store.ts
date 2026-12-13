import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { signAttachmentUrls } from './attachments';




export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  parts: unknown[];
  model: string | null;
  usage: unknown;
  chargedCredits: number | null;
  createdAt: string;
}

export async function ownsThread(userId: string, threadId: string): Promise<boolean> {
  const { data, error } = await createAdminSupabase().from('chat_threads').select('id')
    .eq('id', threadId).eq('user_id', userId).maybeSingle();
  if (error) throw new Error(`chat_threads read failed: ${error.message}`);
  return data !== null;
}

export async function createThread(userId: string, title: string, model: string): Promise<string> {
  const { data, error } = await createAdminSupabase().from('chat_threads')
    .insert({ user_id: userId, title, model }).select('id').single<{ id: string }>();
  if (error) throw new Error(`chat_threads insert failed: ${error.message}`);
  return data.id;
}

export async function insertMessage(input: {
  id?: string; threadId: string; userId: string; role: 'user' | 'assistant'; parts: unknown[];
  model?: string; usage?: unknown; chargedCredits?: number | null;
}): Promise<void> {
  const { error } = await createAdminSupabase().from('chat_messages').insert({
    id: input.id, thread_id: input.threadId, user_id: input.userId, role: input.role, parts: input.parts,
    model: input.model ?? null, usage: input.usage ?? null, charged_credits: input.chargedCredits ?? null,
  });
  if (error) throw new Error(`chat_messages insert failed: ${error.message}`);
  const touched = await createAdminSupabase().from('chat_threads').update({ updated_at: new Date().toISOString() })
    .eq('id', input.threadId).eq('user_id', input.userId);
  if (touched.error) throw new Error(`chat_threads touch failed: ${touched.error.message}`);
}

/** The thread's last messages, oldest first, as the model reads them. */
export async function recentMessages(userId: string, threadId: string, limit = 20): Promise<StoredMessage[]> {
  const { data, error } = await createAdminSupabase().from('chat_messages')
    .select('id, role, parts, model, usage, charged_credits, created_at').eq('thread_id', threadId).eq('user_id', userId)
    .order('created_at', { ascending: false }).limit(limit)
    .returns<{ id: string; role: 'user' | 'assistant'; parts: unknown[]; model: string | null; usage: unknown; charged_credits: number | null; created_at: string }[]>();
  if (error) throw new Error(`chat_messages read failed: ${error.message}`);
  return (data ?? []).reverse().map(toMessage);
}

type ImagePart = { type?: unknown; path?: unknown; url?: string };
const isImagePart = (part: ImagePart): part is ImagePart & { path: string } => part.type === 'image' && typeof part.path === 'string';

function toMessage(row: { id: string; role: 'user' | 'assistant'; parts: unknown[]; model: string | null; usage: unknown; charged_credits: number | null; created_at: string }): StoredMessage {
  return { id: row.id, role: row.role, parts: row.parts, model: row.model, usage: row.usage, chargedCredits: row.charged_credits, createdAt: row.created_at };
}

export async function listThreads(userId: string, limit = 50) {
  const { data, error } = await createAdminSupabase().from('chat_threads').select('id, title, model, created_at, updated_at')
    .eq('user_id', userId).order('updated_at', { ascending: false }).limit(limit)
    .returns<{ id: string; title: string; model: string; created_at: string; updated_at: string }[]>();
  if (error) throw new Error(`chat_threads list failed: ${error.message}`);
  return (data ?? []).map((row) => ({ id: row.id, title: row.title, model: row.model, createdAt: row.created_at, updatedAt: row.updated_at }));
}

/** One of the user's threads with its messages; null when the thread is not the user's. */
export async function readThread(userId: string, threadId: string) {
  const admin = createAdminSupabase();
  const { data: thread, error } = await admin.from('chat_threads').select('id, title, model, created_at, updated_at')
    .eq('id', threadId).eq('user_id', userId).maybeSingle<{ id: string; title: string; model: string; created_at: string; updated_at: string }>();
  if (error) throw new Error(`chat_threads read failed: ${error.message}`);
  if (!thread) return null;
  const { data: rows, error: messagesError } = await admin.from('chat_messages')
    .select('id, role, parts, model, usage, charged_credits, created_at').eq('thread_id', threadId).eq('user_id', userId)
    .order('created_at', { ascending: true })
    .returns<{ id: string; role: 'user' | 'assistant'; parts: unknown[]; model: string | null; usage: unknown; charged_credits: number | null; created_at: string }[]>();
  if (messagesError) throw new Error(`chat_messages read failed: ${messagesError.message}`);
  const messages = (rows ?? []).map(toMessage);
  // An attached image is shown through a signed URL, signed for this read (its stored path is the owner's, checked at the turn).
  const images = messages.flatMap((message) => (message.parts as ImagePart[]).filter(isImagePart));
  const urls = await signAttachmentUrls(images.map((part) => part.path));
  images.forEach((part, index) => { part.url = urls[index]; });
  return {
    thread: { id: thread.id, title: thread.title, model: thread.model, createdAt: thread.created_at, updatedAt: thread.updated_at },
    messages,
  };
}

/** Deletes one of the user's threads; its messages go with it. Returns false when the thread is not the user's. */
export async function deleteThread(userId: string, threadId: string): Promise<boolean> {
  const { data, error } = await createAdminSupabase().from('chat_threads').delete()
    .eq('id', threadId).eq('user_id', userId).select('id').returns<{ id: string }[]>();
  if (error) throw new Error(`chat_threads delete failed: ${error.message}`);
  return (data ?? []).length === 1;
}

 
/** A preview card of the thread carries this token. Checked here, not in a JSON filter: the filter's encoding failed on the stand. */
export async function threadHoldsToken(userId: string, threadId: string, token: string): Promise<boolean> {
  const { data, error } = await createAdminSupabase().from('chat_messages').select('parts')
    .eq('thread_id', threadId).eq('user_id', userId).returns<{ parts: unknown[] | null }[]>();
  if (error) throw new Error(`chat_messages read failed: ${error.message}`);
  return (data ?? []).some((row) => (row.parts ?? []).some((part) => {
    const card = part as { type?: unknown; data?: { result?: { token?: unknown } } } | null;
    return card?.type === 'data-card' && card.data?.result?.token === token;
  }));
}

