import 'server-only';

import type { ResolvedServerUser } from '@/lib/services/supabase-server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { sessionWorkspace } from './csv-import';
import { liveHandle } from './db';
import { liveXUserId } from './scheduler';
import type { XAnalyticsScope } from './types';



export async function resolveSessionXScope(verifiedUser?: ResolvedServerUser): Promise<
  | { kind: 'unauthorized' }
  | { kind: 'no_account' }
  | { kind: 'ok'; scope: XAnalyticsScope; handle: string | null }
> {
  const session = await sessionWorkspace(verifiedUser);
  if (session.kind !== 'ok') return session;
  const admin = createAdminSupabase();
  const xUserId = await liveXUserId(admin, session.workspaceId);
  if (xUserId === null) return { kind: 'no_account' };
  const scope = { workspaceId: session.workspaceId, xUserId };
  return { kind: 'ok', scope, handle: await liveHandle(admin, scope) };
}
