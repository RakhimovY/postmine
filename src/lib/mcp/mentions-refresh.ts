import { GET as repliesSyncStatus, POST as repliesSync } from '@/app/api/replies/sync/route';
import { currentChatCall } from './call-context';
import { routeAnswer, type McpCall } from './tools';

/** A chat's mention answer starts from a sync at most this old. */
const FRESH_MS = 60 * 60 * 1000;

export type MentionsRefresh = { ran: boolean; ok: boolean | null };



export async function refreshMentionsForChat(call: McpCall): Promise<MentionsRefresh | null> {
  if (!currentChatCall()) return null;
  const status = await routeAnswer(call, repliesSyncStatus, '/api/replies/sync');
  const last = (status.body as { lastSuccessfulSyncAt?: string | null } | null)?.lastSuccessfulSyncAt ?? null;
  if (last !== null && Date.now() - Date.parse(last) < FRESH_MS) return { ran: false, ok: null };
  const sync = await routeAnswer(call, repliesSync, '/api/replies/sync', {}, { method: 'POST', body: { reason: 'manual', windowHours: 24 } });
  return { ran: true, ok: sync.status >= 200 && sync.status < 300 };
}
