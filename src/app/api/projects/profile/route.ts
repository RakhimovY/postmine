import 'server-only';
import { z } from 'zod';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { createAdminSupabase } from '@/lib/services/supabase';
import { WorkspaceNotFoundError, updateProjectUrl } from '@/lib/projects/mutations';
import { resolveProject, resolveOwnedProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { nicheSlugsForCategory } from '@/lib/agents/content-contracts';
import { painTermsSchema } from '@/lib/projects/pain-terms-schema';
import {
  FactOperationFailure,
  factOperationCodeFromRpcError,
  factOperationSummaryFromRpcData,
  runFactOperation,
} from '@/lib/facts/operations';
import { textMarkerEarned } from '@/lib/projects/profile-markers';

export const maxDuration = 90;

const patchProfileSchema = z.object({
  projectId: z.string().uuid().optional(),
  category: z.string().max(100).optional(),
  description: z.string().max(2000).optional(),
  // My website edits Audience and Result.
  icp: z.string().trim().max(2000).optional(),
  valueProp: z.string().trim().max(2000).optional(),
  painTerms: painTermsSchema.optional(),
  url: z.string().url().optional().or(z.literal('')),
  teamSize: z.number().int().min(1).max(10000).optional().nullable(),
  handle: z.string().max(100).optional(),
  // About me is trimmed before the profile write.
  aboutMe: z.string().transform((value) => value.trim().slice(0, 4000)).optional(),
  customRules: z.string()
    .refine((value) => !value.includes('\u0000') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value))
    .transform((value) => value.trim())
    .refine((value) => Array.from(value).length <= 500)
    .transform((value) => value || null)
    .nullable().optional(),
}).refine((body) => body.customRules === undefined || body.projectId !== undefined);

export async function PATCH(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  const { user, response } = auth;
  if (response) return response;

  let body: z.infer<typeof patchProfileSchema>;
  try {
    body = patchProfileSchema.parse(await request.json());
  } catch {
    return Response.json({ error: 'invalid_body' }, { status: 400 });
  }
  // Bearer callers name their project explicitly; the default-project fallback is for the cookie website only.
  if (request.headers.has('authorization') && body.projectId === undefined) return Response.json({ error: 'project_required' }, { status: 400 });

  let projectId: string;
  let workspaceId: string;
  try {
    ({ projectId, workspaceId } = await (body.customRules === undefined
      ? resolveProject(user.id, body.projectId)
      : resolveOwnedProject(user.id, body.projectId!)));
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError || err instanceof ProjectNotFoundError) {
      return Response.json({ error: 'workspace_not_found' }, { status: 404 });
    }
    throw err;
  }

  const admin = createAdminSupabase();
  let currentProfile: { description?: string | null; icp?: string | null; value_prop?: string | null; onboarding?: unknown } | null = null;
  if (body.description !== undefined || body.aboutMe !== undefined || body.icp !== undefined || body.valueProp !== undefined) {
    const { data, error } = await admin
      .from('project_profiles')
      .select('description,icp,value_prop,onboarding')
      .eq('project_id', projectId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (error) return Response.json({ error: error.message }, { status: 500 });
    currentProfile = data;
  }
   
  // so a refetch echo cannot claim authorship and a later parse stays able to fill other fields.
  const storedOnboarding = currentProfile?.onboarding;
  const currentAboutMe = storedOnboarding && typeof storedOnboarding === 'object' && 'about_me' in storedOnboarding
    && typeof storedOnboarding.about_me === 'string'
    ? storedOnboarding.about_me
    : '';
  const profilePatch: Record<string, unknown> = {};
  const editedFields: string[] = [];
  if (body.category !== undefined) {
    profilePatch.category = body.category;
    profilePatch.niche_slugs = nicheSlugsForCategory(body.category);
    editedFields.push('category');
  }
  if (body.description !== undefined && textMarkerEarned(currentProfile?.description, body.description)) {
    profilePatch.description = body.description;
    editedFields.push('description');
  }
  if (body.painTerms !== undefined) { profilePatch.pain_terms = body.painTerms; editedFields.push('pain_terms'); }
   
  // never permanently blocks a later parse from filling the field.
  if (body.icp !== undefined && textMarkerEarned(currentProfile?.icp, body.icp)) { profilePatch.icp = body.icp; editedFields.push('icp'); }
  if (body.valueProp !== undefined && textMarkerEarned(currentProfile?.value_prop, body.valueProp)) { profilePatch.value_prop = body.valueProp; editedFields.push('value_prop'); }
  if (body.aboutMe !== undefined && body.aboutMe !== currentAboutMe) editedFields.push('about_me');
  if (body.customRules !== undefined) profilePatch.context_custom_rules = body.customRules;

  if (body.teamSize !== undefined || body.handle !== undefined) {
    const socials: Record<string, unknown> = {};
    if (body.teamSize !== undefined) { socials.team_size = body.teamSize; editedFields.push('socials.team_size'); }
    if (body.handle !== undefined) { socials.handle = body.handle; editedFields.push('socials.handle'); }
    profilePatch.socials = socials;
  }

  if (Object.keys(profilePatch).length > 0 || (body.aboutMe !== undefined && editedFields.includes('about_me'))) {
    try {
      await runFactOperation({
        operation: 'profile_write', projectId, workspaceId, userId: user.id,
        inputCount: editedFields.filter((field) => field === 'description').length,
      }, async () => {
        const { data, error } = await admin.rpc('patch_project_profile_with_markers', {
          p_project_id: projectId,
          p_workspace_id: workspaceId,
          p_patch: profilePatch,
          p_edited_fields: editedFields,
          ...(body.aboutMe === undefined || !editedFields.includes('about_me')
            ? {}
            : { p_about_me: body.aboutMe }),
          p_created_by: user.id,
          p_profile_provenance: 'profile_edit',
          ...(body.category === undefined ? {} : { p_preserve_edited_niche_slugs: true }),
        });
        if (error) throw new FactOperationFailure(factOperationCodeFromRpcError(error));
        return data;
      }, factOperationSummaryFromRpcData);
    } catch (error) {
      if (error instanceof FactOperationFailure) {
        const status = error.code === 'storage_error' ? 500 : 409;
        return Response.json({ error: error.code }, { status });
      }
      throw error;
    }
  }

  if (body.url !== undefined) {
    await updateProjectUrl(projectId, body.url);
  }


  return Response.json({ ok: true });
}
