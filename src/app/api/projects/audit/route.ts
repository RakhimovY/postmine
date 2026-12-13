


import 'server-only';
import { after } from 'next/server';
import { hasLocale } from 'next-intl';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { requireFeature, BillingRequiredError, billingGateResponse } from '@/lib/entitlements/gate';
import {
  prepareAuditPoll,
  beginAuditIfStale,
  runAndPersistAudit,
  completePendingPsi,
} from '@/lib/projects/audit';
import { withLock, LockBusyError } from '@/lib/services/upstash';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { routing } from '@/i18n/routing';
import { logEvent, logError } from '@/lib/log';
import { PSI_LEG_BUDGET_MS } from '@/lib/services/pagespeed';

export const maxDuration = 300;

/**
 * Poll-scheduled PSI runs one 190s fetch leg; mobile and desktop execute concurrently. Hold the per-project lock
 * through both operations and 25s of persistence/scheduling margin: 215s total, leaving 85s before maxDuration=300.
 */
const PSI_BG_LOCK_TTL_SEC = Math.ceil(
  (PSI_LEG_BUDGET_MS + 25_000) / 1_000,
);

/** The no-parsed-project state (returned when the user has no workspace/project yet). */
const NO_PROJECT_STATE = {
  status: 'no_project' as const,
  units: {
    technical: { status: 'queued' as const },
    geo: { status: 'queued' as const },
    psi_mobile: { status: 'queued' as const },
    psi_desktop: { status: 'queued' as const },
  },
  audit: null,
  lastAudited: null,
  stage: null,
  locale: null,
};


export async function GET(request: Request): Promise<Response> {
  const { user } = await resolveServerAuth();
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const userId = user.id;

  const projectParam = new URL(request.url).searchParams.get('project');
  let workspaceId: string;
  let projectId: string;
  try {
    ({ workspaceId, projectId } = await resolveProject(userId, projectParam));
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError) return Response.json(NO_PROJECT_STATE);
    if (err instanceof ProjectNotFoundError) return Response.json({ error: 'not_found' }, { status: 404 });
    throw err;
  }

  const { state, psiWork } = await prepareAuditPoll(
    workspaceId,
    projectId,
  );

  // A poll carrying retrying work schedules only those PSI strategies. Converted accounts
  // reach this same path: prepareAuditPoll turns stored skipped units into retrying units,
  // then this existing after()+single-flight machinery owns completion without a new endpoint.
  if (psiWork) {
    after(async () => {
      try {
        await withLock(`audit:psi:${projectId}`, PSI_BG_LOCK_TTL_SEC, () =>
          completePendingPsi(
            projectId,
            psiWork.url,
            psiWork.runId,
            psiWork.locale,
            psiWork.strategies,
          ),
        );
      } catch (err) {
        // A held lock = another poll is already completing it -> expected no-op, never logged as an error.
        if (!(err instanceof LockBusyError)) logError('audit', 'psi_bg_schedule_failed', err, { projectId });
      }
    });
  }
  return Response.json(state);
}

export async function POST(request: Request): Promise<Response> {
  const { user } = await resolveServerAuth();
  if (!user) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const userId = user.id;
  const params = new URL(request.url).searchParams;

  const force = params.get('force') === '1';

  // Free feature -> resolves with no billing IO. Kept for gate consistency / future-proof.
  try {
    await requireFeature('analytics:seo', userId);
  } catch (err) {
    if (err instanceof BillingRequiredError) return billingGateResponse(err);
    throw err;
  }

  let workspaceId: string;
  let projectId: string;
  try {
    ({ workspaceId, projectId } = await resolveProject(userId, params.get('project')));
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError) return Response.json(NO_PROJECT_STATE);
    if (err instanceof ProjectNotFoundError) return Response.json({ error: 'not_found' }, { status: 404 });
    throw err;
  }

  // ?locale=<en|ru> (the client's UI language) -> PSI returns localized Lighthouse strings.
  const rawLocale = params.get('locale');
  const locale = hasLocale(routing.locales, rawLocale) ? rawLocale : routing.defaultLocale;

  const result = await beginAuditIfStale(workspaceId, projectId, force);

  if (result.scheduled && result.workspaceId && result.projectId && result.url) {
    const { workspaceId: wsId, projectId: pId, url } = result;
    logEvent('audit', 'scheduled', { workspaceId: wsId, projectId: pId, force });
    after(() =>
      runAndPersistAudit(wsId, pId, url, undefined, locale, {
        runId: result.runId,
        userId,
      }).catch((e) =>
        logError('audit', 'background_failed', e, { projectId: pId }),
      ),
    );
  }
  return Response.json(result.state);
}
