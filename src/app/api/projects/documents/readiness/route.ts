import 'server-only';
import { after } from 'next/server';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { getOwnedWorkspace, WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { logError } from '@/lib/log';
import {
  getCompetitorStatus,
  needsGeneration,
  runCompetitorAnalysisJob,
} from '@/lib/projects/competitor-status';
import { isRealCompetitorDossier } from '@/lib/projects/doc-engine';

 
export const maxDuration = 300;



export async function GET(request: Request): Promise<Response> {

  const { user, error: authError } = await resolveServerAuth();
  if (authError || !user) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const projectId = new URL(request.url).searchParams.get('projectId');
  if (!projectId) return Response.json({ error: 'missing_projectId' }, { status: 400 });

  let workspaceId: string;
  try {
    const ws = await getOwnedWorkspace(user.id);
    workspaceId = ws.id;
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError) {
      return Response.json({ error: 'workspace_not_found' }, { status: 404 });
    }
    throw err;
  }

  const admin = createAdminSupabase();
  const { data: doc, error } = await admin
    .from('project_documents')
    .select('id, content_md, is_edited')
    .eq('project_id', projectId)
    .eq('workspace_id', workspaceId)
    .eq('kind', 'competitor_analysis')
    .maybeSingle();

  if (error) return Response.json({ error: error.message }, { status: 500 });
  // No competitor_analysis row yet (unparsed / no doc) -> nothing to mark generating.
  if (!doc) return Response.json({ notReady: [] });

  const contentMd = (doc.content_md as string | null) ?? '';
  const isEdited = Boolean(doc.is_edited);
  // DB-backed readiness, identical to the [id] GET: a manual edit or a real stored dossier = ready.
  if (isEdited || isRealCompetitorDossier(contentMd)) {
    return Response.json({ notReady: [] });
  }

  // Placeholder/empty -> (re)trigger generation for absent/failed/stale (Redis dedup) and report
  // not-ready so the row shimmers while the background job runs.
  const rec = await getCompetitorStatus(projectId);
  if (needsGeneration(rec, Date.now())) {
    after(() =>
      runCompetitorAnalysisJob(workspaceId, projectId).catch((e) => {
        console.error('[documents/readiness] competitor gen failed:', e);
        logError('documents-readiness', 'competitor_gen_failed', e);
      }),
    );
  }
  return Response.json({ notReady: ['competitor_analysis'] });
}
