import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { RepliesScope } from '@/lib/replies/store';
import { homeDraftPatchSchema, homeDraftViewSchema, homeIdSchema, type HomeDraftPatch, type HomeDraftView } from './contract';
import { HomeStorageError, homeRpc, homeScopeArgs, reauthorizeHomeScope } from './store';

export async function readHomeDraft(scope: RepliesScope, draftRefId: string,
  admin: SupabaseClient = createAdminSupabase()): Promise<HomeDraftView> {
  await reauthorizeHomeScope(admin, scope);
  const draft = await homeRpc<unknown>(admin, 'home_read_draft', { ...homeScopeArgs(scope), p_ref: homeIdSchema.parse(draftRefId) });
  if (draft === null) throw new HomeStorageError('draft', 'home_not_found');
  return homeDraftViewSchema.parse(draft);
}

/** Strict parsing precedes every write. Revision conflict leaves the original text untouched. */
export async function patchHomeDraft(scope: RepliesScope, draftRefId: string, command: HomeDraftPatch,
  admin: SupabaseClient = createAdminSupabase()): Promise<HomeDraftView> {
  const patch = homeDraftPatchSchema.parse(command);
  await reauthorizeHomeScope(admin, scope);
  return homeDraftViewSchema.parse(await homeRpc<unknown>(admin, 'home_patch_draft', { ...homeScopeArgs(scope),
    p_ref: homeIdSchema.parse(draftRefId), p_revision: patch.revision, p_text: patch.text }));
}

