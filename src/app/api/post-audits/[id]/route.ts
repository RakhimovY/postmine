


import { after } from 'next/server';

import { resolvePostAuditProviderMode, unavailableResponse } from '@/lib/post-audit-runs/mode';

import { defaultPostAuditDeps } from '@/lib/post-audit-runs/deps';
import { readGuestOwner } from '@/lib/post-audit-runs/guest';
import { driveRunIfClaimable } from '@/lib/post-audit-runs/recover';
import { cancelOwnedRun } from '@/lib/post-audit-runs/runner';
import { buildSnapshotDto } from '@/lib/post-audit-runs/snapshot';
import { getRunForOwner, listRunPosts } from '@/lib/post-audit-runs/store';
import { isTerminalRunStatus, isValidRunId } from '@/lib/post-audit-runs/types';
import { createAdminSupabase } from '@/lib/services/supabase';
import { logError } from '@/lib/log';

export const runtime = 'nodejs';
/** The after-the-response drive's ceiling: `invocationBudgetMs` 240 s plus one wave of margin. */
export const maxDuration = 300;

function notFound(): Response {
  return Response.json({ error: 'not_found' }, { status: 404 });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const mode = resolvePostAuditProviderMode();
  if (mode === 'off') return unavailableResponse();
  const { id } = await params;
  if (!isValidRunId(id)) return notFound();
  const owner = readGuestOwner(request);
  if (owner === null) return notFound();

  const admin = createAdminSupabase();
  const run = await getRunForOwner(admin, id, owner);
  if (run === null) return notFound();

  // Observer kick (trigger A), after the response: the snapshot never blocks on a drive.
  if (!isTerminalRunStatus(run.status)) {
    after(async () => {
      try {
        await driveRunIfClaimable(defaultPostAuditDeps(), id);
      } catch (error) {
        // The kick is best-effort; the lease TTL keeps the run recoverable. The failure is still reported.
        logError('post-audits', 'observer_kick_failed', error);
      }
    });
  }

  const posts = await listRunPosts(admin, id);
  return Response.json(buildSnapshotDto(run, posts, mode), { status: 200 });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const mode = resolvePostAuditProviderMode();
  if (mode === 'off') return unavailableResponse();
  const { id } = await params;
  if (!isValidRunId(id)) return notFound();
  const owner = readGuestOwner(request);
  if (owner === null) return notFound();

  const admin = createAdminSupabase();
  const run = await getRunForOwner(admin, id, owner);
  if (run === null) return notFound();

  // No new operations start after this point; an in-flight checkpoint may complete.
  const cancelled = await cancelOwnedRun(admin, id);
  const status = cancelled !== null ? 'cancelled' : run.status;
  return Response.json({ runId: id, status }, { status: 200 });
}
