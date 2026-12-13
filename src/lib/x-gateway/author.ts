import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { ensureFreshXCreds } from '@/lib/services/x-token';
import { createXGateway, type XGateway } from './index';
import type { XScope } from './ledger';
import { localAuthorSource } from './read-choice';

/** Only the single-author tool may obtain a reader. Never expose a configured general gateway. */
export async function localAuthorReader(scope: XScope, tool: 'author_analysis' | 'bangers_search', beforeProfile: () => Promise<void>) {
  const admin = createAdminSupabase();
  const source = await localAuthorSource(admin, scope);
  if (source === 'twitterapi') return source;
  if (!source || tool !== 'author_analysis') return null;
  const { data, error } = await admin.from('social_accounts').select('id,encrypted_credentials,token_expires_at')
    .eq('id', source.accountId).eq('workspace_id', scope.workspaceId).eq('platform', 'x').is('disconnected_at', null)
    .abortSignal(new AbortController().signal).maybeSingle();
  if (error || !data?.encrypted_credentials) return null;
  const { accessToken } = await ensureFreshXCreds(data);
  const { readOfficial } = createXGateway({ admin, official: {
    ...source, beforeProfile,
    transport: (path, params, signal) => fetch(`https://api.x.com${path}?${new URLSearchParams(params)}`, {
      headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store', redirect: 'error', signal,
    }),
  } });
  let cursor: Extract<Parameters<XGateway['readOfficial']>[0], { op: 'user_tweet_timeline' }>['cursor'];
  return {
    profile: (username: string) => readOfficial({ op: 'user_info', username, scope }),
    async timeline(userId: string) {
      const page = await readOfficial({ op: 'user_tweet_timeline', userId, cursor, includeReplies: false, scope });
      if ('tweets' in page) cursor = page.nextCursor ?? undefined;
      return page;
    },
  };
}
