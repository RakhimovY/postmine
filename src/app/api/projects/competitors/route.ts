import 'server-only';
import { z } from 'zod';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import {
  WorkspaceNotFoundError,
  replaceProjectCompetitors,
  listProjectCompetitors,
} from '@/lib/projects/mutations';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { hasEffectiveAccessForUser } from '@/lib/billing';
import { competitorLimit } from '@/lib/entitlements';
import { invalidateCompetitorDossier } from '@/lib/projects/competitor-status';
import { normalizeUrl } from '@/lib/services/competitors';
import { normalizePublicWebsiteUrl } from '@/lib/url';
import { mergeCompetitors } from './_lib';

 
export const maxDuration = 300;

function normalizeCompetitorUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const normalized = normalizePublicWebsiteUrl(trimmed);
  return normalized ? normalizeUrl(normalized) : trimmed;
}

const competitorRowSchema = z.object({
  name: z.string().max(200),
  url: z.string()
    .refine((raw) => raw.trim() === '' || normalizePublicWebsiteUrl(raw) !== null)
    .transform(normalizeCompetitorUrlInput)
    .pipe(z.string().url().or(z.literal(''))),
});

const patchCompetitorsSchema = z.object({
  projectId: z.string().uuid().optional(),
  competitors: z.array(competitorRowSchema).max(20),
});

export async function PATCH(request: Request): Promise<Response> {
  const { user, response } = await requirePermanentUser();
  if (response) return response;

  let body: z.infer<typeof patchCompetitorsSchema>;
  try {
    body = patchCompetitorsSchema.parse(await request.json());
  } catch {
    return Response.json({ error: 'invalid_body' }, { status: 400 });
  }

  let workspaceId: string;
  let projectId: string;
  try {
    ({ workspaceId, projectId } = await resolveProject(user.id, body.projectId));
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError || err instanceof ProjectNotFoundError) {
      return Response.json({ error: 'workspace_not_found' }, { status: 404 });
    }
    throw err;
  }

  // The client only saw its tier's visible window; merge into the full stored set so rows the
  // client never saw are never dropped (F3). cap === null (paid) => the client saw everything.
  const hasAccess = await hasEffectiveAccessForUser(user.id);
  const cap = competitorLimit(hasAccess);
  const existing = await listProjectCompetitors(projectId);
  const { merged, changed } = mergeCompetitors(existing, body.competitors, cap);

  await replaceProjectCompetitors(workspaceId, projectId, merged);

  // When the set actually changed, the stored dossier is stale: invalidate it so a fresh run
  // regenerates against the new list (a manually edited dossier is left untouched).
  if (changed) {
    await invalidateCompetitorDossier(workspaceId, projectId);
  }

  return Response.json({ ok: true });
}
