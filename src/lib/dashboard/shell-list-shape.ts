import 'server-only';

import type { AdminClient } from '@/lib/replies/store';
import { createAdminSupabase } from '@/lib/services/supabase';
import { connectedAccountId } from '@/lib/composer-drafts/service';
import type { QueueSchedule } from '@/lib/queue/contract';
import { queueSeed, readQueueBookedAt, readQueueSchedule } from '@/lib/queue/schedule-service';




export type ShellQueueCounts = { drafts: number; scheduled: number; sent: number; failed: number };

/** `saved`: the owner's stored schedule. Otherwise `seed` is the account's initial-pattern seed (no row exists yet). */
export type ShellQueueLayout = { saved: true; schedule: QueueSchedule; bookedAt: string[] } | { saved: false; seed: string; bookedAt: string[] };

export type ShellListShape = {
  queueCounts: ShellQueueCounts | null;
  queueLayout: ShellQueueLayout | null;
  myRepliesCount: number | null;
  feedsCount: number | null;
};

export type ShellListScope = {
  userId: string;
  workspaceId: string;
  projectId: string;
  /** The live X account id (own posts and feeds are keyed by it); null = not connected, counts are unknown. */
  xUserId: string | null;
};

async function readQueueCounts(admin: AdminClient, scope: ShellListScope): Promise<ShellQueueCounts | null> {
  try {
    const { data, error } = await admin.rpc('list_composer_entries', {
      p_user_id: scope.userId,
      p_workspace_id: scope.workspaceId,
      p_project_id: scope.projectId,
      p_tab: 'drafts',
      p_offset: 0,
      p_limit: 1,
    });
    if (error) return null;
    const counts = (data as { counts?: Partial<ShellQueueCounts> } | null)?.counts;
    if (!counts) return null;
    return { drafts: counts.drafts ?? 0, scheduled: counts.scheduled ?? 0, sent: counts.sent ?? 0, failed: counts.failed ?? 0 };
  } catch {
    return null;
  }
}

async function readMyRepliesCount(admin: AdminClient, scope: ShellListScope): Promise<number | null> {
  if (scope.xUserId === null) return null;
  try {
    const { count, error } = await admin.from('x_own_posts')
      .select('post_id', { count: 'exact', head: true })
      .eq('workspace_id', scope.workspaceId)
      .eq('x_user_id', scope.xUserId)
      .eq('kind', 'reply');
    return error ? null : count ?? null;
  } catch {
    return null;
  }
}

/**
 * The Queue's first-paint layout: the owner's saved schedule, or (no saved row yet) the account's one-time initial-pattern seed,
 * with the Scheduled instants either way. Unreadable or unconnected = null (the Queue then reads on the client).
 */
async function readQueueLayoutShape(scope: ShellListScope): Promise<ShellQueueLayout | null> {
  try {
    const accountId = await connectedAccountId(scope);
    const schedule = await readQueueSchedule(scope, accountId);
    const bookedAt = await readQueueBookedAt(scope);
    return schedule ? { saved: true, schedule, bookedAt } : { saved: false, seed: queueSeed(accountId), bookedAt };
  } catch {
    return null;
  }
}

async function readFeedsCount(admin: AdminClient, scope: ShellListScope): Promise<number | null> {
  if (scope.xUserId === null) return null;
  try {
    const { count, error } = await admin.from('feeds')
      .select('id', { count: 'exact', head: true })
      .eq('workspace_id', scope.workspaceId)
      .eq('user_id', scope.userId)
      .eq('x_account_id', scope.xUserId);
    return error ? null : count ?? null;
  } catch {
    return null;
  }
}

/** The four DB reads run in parallel; the page waits for the slowest, not their sum. */
export async function readShellListShape(scope: ShellListScope): Promise<ShellListShape> {
  const admin = createAdminSupabase();
  const [queueCounts, queueLayout, myRepliesCount, feedsCount] = await Promise.all([
    readQueueCounts(admin, scope),
    readQueueLayoutShape(scope),
    readMyRepliesCount(admin, scope),
    readFeedsCount(admin, scope),
  ]);
  return { queueCounts, queueLayout, myRepliesCount, feedsCount };
}
