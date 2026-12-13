import 'server-only';

import { after } from 'next/server';
import { isSelfHostOriginPair } from '@/lib/csp';
import { prewarmInitialMentions } from '@/lib/home/mentions';
import { logWarn } from '@/lib/log';
import type { RepliesScope } from '@/lib/replies/store';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { createAdminSupabase } from '@/lib/services/supabase';
import { lease, startInitialLoad } from '@/lib/x-analytics/collector';
import { collectConnectWindows } from '@/lib/x-analytics/post-connect';

/** Only verified local start and ENTRY call this. Losing an after() registration must leave no claim. */
export function scheduleFirstXRead(scope: RepliesScope) {
  const failed = (reason: string) => logWarn('x-analytics', 'first_run_failed', { workspaceId: scope.workspaceId, reason });
  try {
    after(() => resumeFirstXRead(scope).catch(() => failed('collection')));
  } catch {
    failed('registration');
  }
}

async function resumeFirstXRead(scope: RepliesScope) {
  if (!isSelfHostOriginPair()) return;
  const admin = createAdminSupabase({ uncachedReads: true });
  const { workspaceId, userId, xAccountId: xUserId } = scope;
  const account = { workspaceId, userId, xUserId };
  const marker = { workspaceId, xUserId: '0' };
  const key = `x-read-first-run:${xUserId}`;
  // Even a refused lease RPC can insert a row. A fixed cutoff makes any successful run final.
  if (!await canStartXRead(scope, admin)) return;
  const claim = await lease(admin, marker, 'range', key, 'claim', null, {
    params: { kind: 'first-run' }, freshAfter: '1970-01-01T00:00:00.000Z', leaseMs: 800_000,
  });
  if (!claim.claimed || typeof claim.token !== 'string') return;
  const current = async () => {
    const { data, error } = await admin.from('x_collection_coverage').select('token')
      .match({ workspace_id: workspaceId, x_user_id: '0', job: 'range', range_key: key })
      .gt('deadline_at', 'now').maybeSingle();
    return !error && data?.token === claim.token && await canStartXRead(scope, admin);
  };
  const evidence = async () => {
    const { data, error } = await admin.from('x_collection_coverage').select('job,status,last_success_28_at')
      .match({ workspace_id: workspaceId, x_user_id: xUserId, range_key: '' });
    if (error) throw error;
    return {
      window: data.some(row => row.job === 'window' && row.last_success_28_at),
      initial: data.some(row => row.job === 'initial' && row.status === 'complete'),
    };
  };

  let status = 'partial';
  try {
    const before = await evidence();
    if (!before.window) {
      if (!await current()) return;
      await collectConnectWindows(admin, account);
    }
    if (!before.initial) {
      if (!await current()) return;
      const run = await startInitialLoad(admin, account);
      if (run && await current()) await run();
    }
    if (!await current() || !await prewarmInitialMentions(admin, scope)) return;
    const saved = await evidence();
    if (saved.window && saved.initial && await current()) status = 'complete';
  } finally {
    const result = await lease(admin, marker, 'range', key, 'finish', claim.token, { status });
    if (result.live !== true) logWarn('x-analytics', 'first_run_failed', { workspaceId, reason: 'lease_lost' });
  }
}
