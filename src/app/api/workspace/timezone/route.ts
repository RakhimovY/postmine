/**
 * POST /api/workspace/timezone
 *
 * Captures the user's browser timezone on first login.
 * Ownership-guarded: the authenticated user must own the workspace
 * (workspace.owner_id === user.id), otherwise 403. The underlying
 * captureTimezone is a no-op if timezone is already set.
 *
 * Body: { workspaceId: string; timezone: string }
 */

import { NextResponse } from 'next/server';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { captureTimezoneOwned, WorkspaceOwnershipError } from '@/lib/workspace';
import { trackServer } from '@/lib/analytics-server';

export async function POST(request: Request) {
  const { user } = await resolveServerAuth();
  if (!user) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as Record<string, unknown>).workspaceId !== 'string' ||
    typeof (body as Record<string, unknown>).timezone !== 'string'
  ) {
    return NextResponse.json({ error: 'Missing workspaceId or timezone' }, { status: 400 });
  }

  const { workspaceId, timezone } = body as { workspaceId: string; timezone: string };

  try {
    await captureTimezoneOwned(workspaceId, user.id, timezone);
    void trackServer('timezone_captured', { userId: user.id });
  } catch (err) {
    if (err instanceof WorkspaceOwnershipError) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    console.error('[timezone] captureTimezoneOwned failed:', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
