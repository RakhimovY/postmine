import 'server-only';
import { z } from 'zod';
import { after } from 'next/server';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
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

const patchDocSchema = z.object({
  content_md: z.string().max(100_000),
});



export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;

  const { user, error: authError } = await resolveServerAuth();
  if (authError || !user) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }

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
    .select('id, project_id, kind, title, content_md, is_edited')
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .maybeSingle();

  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!doc) return Response.json({ error: 'not_found' }, { status: 404 });

  const kind = doc.kind as string;
  const title = (doc.title as string | null) ?? null;
  const projectId = doc.project_id as string;

   
  // stored dossier (or a manual edit) is served straight from the DB, so an entitled user
  // opening a good dossier >24h after generation is NOT told "generating" and does NOT trigger
  // a fresh scrape of ~10 rival sites. Redis is only the in-flight dedup lock for the trigger.
  if (kind === 'competitor_analysis') {
    const contentMd = doc.content_md ?? '';
    if (doc.is_edited || isRealCompetitorDossier(contentMd)) {
      return Response.json({ content_md: contentMd, kind, title });
    }
    // Only a placeholder/empty doc reaches here: (re)trigger generation for absent/failed/stale
    // (Redis dedup), and signal the client to show the "still generating" toaster.
    const rec = await getCompetitorStatus(projectId);
    if (needsGeneration(rec, Date.now())) {
      after(() =>
        runCompetitorAnalysisJob(workspaceId, projectId).catch((e) => {
          console.error('[documents] competitor first-open gen failed:', e);
          logError('documents', 'competitor_gen_failed', e);
        }),
      );
    }
    return Response.json({ status: 'generating', kind });
  }

  // Every document kind is available on every plan.
  return Response.json({ content_md: doc.content_md ?? '', kind, title });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;

  const { user, response } = await requirePermanentUser();
  if (response) return response;

  let body: z.infer<typeof patchDocSchema>;
  try {
    body = patchDocSchema.parse(await request.json());
  } catch {
    return Response.json({ error: 'invalid_body' }, { status: 400 });
  }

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

  // Load the target doc first: we need its is_free for the billing gate (F4) and its
  // existence for an honest 404 (before this, a PATCH to a since-deleted id updated 0
   
  const { data: doc, error: readError } = await admin
    .from('project_documents')
    .select('id, kind')
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (readError) return Response.json({ error: readError.message }, { status: 500 });
  if (!doc) return Response.json({ error: 'not_found' }, { status: 404 });

  // F2: mark the row is_edited=true so machine regeneration (parse re-run / on-pay dossier)
  // SKIPS it and never silently clobbers this manual edit. `.select('id')` gives the affected
  // rows so a 0-row update (stale id, lost the TOCTOU race) is an honest 404, not a false 200.
  const { data: updated, error } = await admin
    .from('project_documents')
    .update({ content_md: body.content_md, is_edited: true, edited_at: new Date().toISOString() })
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .select('id');

  if (error) return Response.json({ error: error.message }, { status: 500 });
  if (!updated || updated.length === 0) return Response.json({ error: 'not_found' }, { status: 404 });
  return Response.json({ ok: true });
}
