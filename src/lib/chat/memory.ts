import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';




export const CHAT_MEMORY_LIMIT = 50;

export interface ChatMemoryRow {
  id: string;
  text: string;
  createdAt: string;
}

/** The user's habits, oldest first. */
export async function listChatMemory(userId: string): Promise<ChatMemoryRow[]> {
  const { data, error } = await createAdminSupabase().from('chat_memory').select('id, text, created_at')
    .eq('user_id', userId).order('created_at', { ascending: true }).order('id', { ascending: true })
    .limit(CHAT_MEMORY_LIMIT).returns<{ id: string; text: string; created_at: string }[]>();
  if (error) throw new Error(`chat_memory read failed: ${error.message}`);
  return (data ?? []).map((row) => ({ id: row.id, text: row.text, createdAt: row.created_at }));
}

/** Saves one habit and returns its id. The 51st save drops the oldest row, in the same transaction. */
export async function saveChatMemory(userId: string, text: string): Promise<string> {
  const { data, error } = await createAdminSupabase().rpc('chat_memory_save', { p_user_id: userId, p_text: text });
  if (error) throw new Error(`chat_memory save failed: ${error.message}`);
  return data as string;
}

/** Removes one of the user's habits. Returns false when the id is not one of the user's rows. */
export async function forgetChatMemory(userId: string, id: string): Promise<boolean> {
  const { data, error } = await createAdminSupabase().from('chat_memory').delete()
    .eq('id', id).eq('user_id', userId).select('id').returns<{ id: string }[]>();
  if (error) throw new Error(`chat_memory delete failed: ${error.message}`);
  return (data ?? []).length === 1;
}
