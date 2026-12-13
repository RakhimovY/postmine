


import { createAdminSupabase } from '@/lib/services/supabase';
import { liveXUserId } from '@/lib/x-analytics/scheduler';
import { XAnalyticsStorageError } from '@/lib/x-analytics/db';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import type { ResolvedServerUser } from '@/lib/services/supabase-server';
import { readCsvRequestBody, resolveCsvAccount, sessionWorkspace, type CsvAccount } from '@/lib/x-analytics/csv-import';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function activeCsvAccount(user?: ResolvedServerUser): Promise<Response | CsvAccount> {
  const session = await sessionWorkspace(user);
  if (session.kind !== 'ok') return Response.json({ error: 'unauthorized' }, { status: 401 });
  const admin = createAdminSupabase();
  const xUserId = await liveXUserId(admin, session.workspaceId);
  if (xUserId === null) return Response.json({ error: 'no_account' }, { status: 409 });
  const { data, error } = await admin
    .from('social_accounts')
    .select('id')
    .eq('workspace_id', session.workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null)
    .eq('meta->>xUserId', xUserId)
    .limit(1);
  if (error) throw new XAnalyticsStorageError('social_accounts', error.message);
  const socialAccountId = data?.[0]?.id;
  const resolution = typeof socialAccountId === 'string' ? await resolveCsvAccount(socialAccountId, user) : null;
  if (resolution?.kind === 'ok') return resolution.account;
  if (resolution?.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401 });
  return Response.json({ error: 'no_account' }, { status: 409 });
}

export async function csvRequest(request: Request): Promise<Response | { account: CsvAccount; body: Record<string, unknown> }> {
  const body = await readCsvRequestBody(request);
  if (body === 'too_large') return Response.json({ error: 'file_too_large' }, { status: 413 });
  if (body === 'invalid') return Response.json({ error: 'invalid_body' }, { status: 400 });
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const account = await activeCsvAccount(auth?.user ?? undefined);
  if (account instanceof Response) return account;
  return { account, body };
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
