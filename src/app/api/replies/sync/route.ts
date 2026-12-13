


import { resolveRepliesAccount } from '@/lib/replies/server';
import {
  defaultProviderSyncDeps,
  runProviderRepliesSync,
} from '@/lib/replies/provider-sync';
import { readRepliesSyncStatus, readRepliesPrewarmProgress } from '@/lib/replies/sync';
import { mentionsCoverageFresh } from '@/lib/replies/mentions-freshness';
import { createAdminSupabase } from '@/lib/services/supabase';
import { canStartXRead } from '@/lib/selfhost-jobs';
import { xReadMinuteRefusal, xRefreshDailyRefusal } from '@/lib/x-read-budget';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (resolution.kind !== 'connected') {
    return Response.json(
      {
        jobId: null,
        running: false,
        startedAt: null,
        lastSuccessfulSyncAt: null,
        coveredTo: null,
        cooldownUntil: null,
        budgetPaused: false,
        error: resolution.kind,
      },
      { status: 200 },
    );
  }

  const body = (await request.json().catch(() => ({}))) as { reason?: unknown; xAccountId?: unknown; windowHours?: unknown };
   
  const windowHours = Number.isInteger(body.windowHours) && (body.windowHours as number) >= 1 && (body.windowHours as number) <= 168
    ? body.windowHours as number : undefined;
  // A body naming an X account other than the session's connected one is refused before any run: zero provider calls.
  if (body.xAccountId !== undefined && body.xAccountId !== resolution.account.xAccountId) {
    return Response.json({
      jobId: null,
      running: false,
      startedAt: null,
      lastSuccessfulSyncAt: null,
      coveredTo: null,
      cooldownUntil: null,
      budgetPaused: false,
      error: 'account_mismatch',
    }, { status: 200 });
  }
  const requested = body.reason === 'auto' || body.reason === 'open' ? body.reason : 'manual';

  const admin = createAdminSupabase();
  const transport = 'provider' as const;
   
  const current = requested === 'open' ? await readRepliesSyncStatus({ admin, now: () => new Date() }, resolution.account) : null;
  if (current && mentionsCoverageFresh(current.coveredTo, Date.now())) return Response.json(current);
  if (!await canStartXRead(resolution.account, admin)) {
    const status = current ?? await readRepliesSyncStatus({ admin, now: () => new Date() }, resolution.account);
    return Response.json({ ...status, transport, status: 'failed', error: 'missing_key' }, { status: 502 });
  }
   
  const minute = await xReadMinuteRefusal(resolution.account.userId);
  if (minute) return minute;
  const daily = await xRefreshDailyRefusal('mentions', resolution.account.userId);
  if (daily) return daily;
  const outcome = await runProviderRepliesSync(defaultProviderSyncDeps(admin), resolution.account,
    { reason: requested === 'auto' ? 'auto' : 'manual', windowHours });
  const status = await readRepliesSyncStatus({ admin, now: () => new Date() }, resolution.account);
   
  // failed/paused, `error` carries the provider reason (never null when failed), and the
   
  // hoists `nextAllowedAt` alongside the last persisted state it repeats.
  const payload = {
    ...status,
    transport,
    providerSync: outcome,
    ...(outcome.status === 'failed' || outcome.status === 'paused'
      ? { status: outcome.status, error: outcome.error }
      : {}),
    ...(outcome.nextAllowedAt !== null ? { nextAllowedAt: outcome.nextAllowedAt } : {}),
  };
  return Response.json(payload, { status: outcome.status === 'failed' ? 502 : 200 });
}

export async function GET(request?: Request): Promise<Response> {
  const auth = request?.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (resolution.kind !== 'connected') {
    return Response.json({
      jobId: null,
      running: false,
      startedAt: null,
      lastSuccessfulSyncAt: null,
      coveredTo: null,
      cooldownUntil: null,
      budgetPaused: false,
      error: resolution.kind,
    });
  }
  const admin = createAdminSupabase();
  if (request && new URL(request.url).searchParams.get('progress') === 'home') {
    return Response.json(await readRepliesPrewarmProgress({ admin, now: () => new Date() }, resolution.account));
  }
  const status = await readRepliesSyncStatus({ admin, now: () => new Date() }, resolution.account);
  return Response.json(status);
}
