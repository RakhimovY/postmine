


import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import type { ProductProfile } from './project-body-schema';
import { nicheSlugsForCategory } from '@/lib/agents/content-contracts';
import {
  selectRetrievalCompetitorNames,
  type Competitor,
  type CompetitorRelationship,
} from '@/lib/services/competitors';
import {
  FactOperationFailure,
  factOperationCodeFromRpcError,
  factOperationSummaryFromRpcData,
  runFactOperation,
} from '@/lib/facts/operations';

// ─── typed errors ─────────────────────────────────────────────────────────────

/** No workspace found for the user (or not owned). Surface as 404 in the route. */
export class WorkspaceNotFoundError extends Error {
  constructor(userId: string) {
    super(`workspace_not_found: ${userId}`);
    this.name = 'WorkspaceNotFoundError';
  }
}

// ─── shared shapes ──────────────────────────────────────────────────────────────

// ─── workspace resolution + ownership ──────────────────────────────────────────

/**
 * Resolve the user's default (oldest) workspace, verifying ownership via owner_id.
 * Throws WorkspaceNotFoundError when the user owns no workspace.
 */
export async function getOwnedWorkspace(
  userId: string,
): Promise<{ id: string }> {
  const admin = createAdminSupabase();

  const { data, error } = await admin
    .from('workspaces')
    .select('id')
    .eq('owner_id', userId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`getOwnedWorkspace(${userId}): ${error.message}`);
  if (!data) throw new WorkspaceNotFoundError(userId);

  return { id: data.id as string };
}

 

/** A project row as shown in the switcher (never leaks another workspace's rows: caller scopes by workspaceId). */
export interface ProjectRow {
  id: string;
  name: string;
  url: string | null;
  is_default: boolean;
  created_at: string;
}

/**
 * List a workspace's projects (default first, then oldest). Admin client; the CALLER is
 * responsible for having resolved the workspace as owned by the user.
 */
export async function listProjects(workspaceId: string): Promise<ProjectRow[]> {
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('projects')
    .select('id, name, url, is_default, created_at')
    .eq('workspace_id', workspaceId)
    .order('is_default', { ascending: false })
    .order('created_at', { ascending: true });
  if (error) throw new Error(`listProjects(${workspaceId}): ${error.message}`);
  return (data ?? []) as ProjectRow[];
}

/**
 * Create a NON-default project under a workspace and return its id. The per-tier slot gate
 * (requireProjectSlot) MUST be checked by the caller BEFORE this. url is optional (a project
 * can exist before its first parse).
 */
export async function createProject(
  workspaceId: string,
  name: string,
  url?: string | null,
): Promise<string> {
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('projects')
    .insert({ workspace_id: workspaceId, name, url: url ?? null, is_default: false })
    .select('id')
    .single();
  if (error || !data) throw new Error(`createProject(${workspaceId}): ${error?.message ?? 'no row'}`);
  return data.id as string;
}



/**
 * THE COLLAPSED-READ PATTERN, named here because it has appeared repeatedly and the next one should
 * be recognised before it ships rather than in review:
 *
 *   A read that collapses "could not read" into "nothing there", and is then used to gate a
 *   decision. Absence and failure are different facts, the code has both available, and they get
 *   merged into one falsy value that answers a question it cannot answer.
 *
 *   1. `loadProjectUrl()` returned `''` on a failed read and gated a destructive url overwrite.
 *      Fixed by `readProjectUrl` below, which the parse route fails closed on.
 *   2. `resolveServerAuth()`'s `{ user: null, error }` was collapsed into clean-unauthenticated and
 *      gated auth-cookie destruction. Fixed in the auth callback by retrying once, then treating a
 *      persistent error as its own case rather than as "no session".
 *
 *   The rule: a decision is reachable only from a state you actually read. Three states, and fail
 *   closed on the unread one. `loadProjectUrl` carries the counterpart warning at its definition,
 *   because a contract stated at only one end protects only one end.
 */
export type ProjectUrlRead = { ok: true; url: string | null } | { ok: false };

export async function readProjectUrl(projectId: string): Promise<ProjectUrlRead> {
  const admin = createAdminSupabase();
  try {
    const { data, error } = await admin
      .from('projects')
      .select('url')
      .eq('id', projectId)
      .maybeSingle<{ url: string | null }>();
    // An error means we do not know. A clean miss means the project genuinely has no url yet.
    if (error) return { ok: false };
    return { ok: true, url: data?.url ?? null };
  } catch {
    return { ok: false };
  }
}



export async function swapProjectUrl(
  projectId: string,
  expectedUrl: string | null,
  nextUrl: string,
): Promise<boolean> {
  const admin = createAdminSupabase();
  const base = admin.from('projects').update({ url: nextUrl }).eq('id', projectId);
  const { data, error } = await (
    expectedUrl === null ? base.is('url', null) : base.eq('url', expectedUrl)
  ).select('id');
  // A failed write is not a lost race; surface it rather than reporting a benign conflict.
  if (error) throw new Error(`swapProjectUrl(${projectId}): ${error.message}`);
  return (data?.length ?? 0) > 0;
}

 
export async function updateProjectUrl(projectId: string, url: string): Promise<void> {
  const admin = createAdminSupabase();
  const { error } = await admin.from('projects').update({ url }).eq('id', projectId);
  if (error) throw new Error(`updateProjectUrl(${projectId}): ${error.message}`);
}

// ─── project_profiles ────────────────────────────────────────────────────────

export const PROJECT_PROFILE_MUTATION_COLUMNS = [
  'name', 'tagline', 'one_liner', 'description', 'category', 'icp', 'value_prop',
  'primary_search_evidence', 'features', 'pricing', 'brand_voice', 'socials',
  'pain_terms', 'competitor_names',
  'niche_slugs',
] as const;

export function buildProjectProfilePayload(
  profile: ProductProfile,
  existingSocials?: ProductProfile['socials'] | null,
): Record<
  (typeof PROJECT_PROFILE_MUTATION_COLUMNS)[number],
  ProductProfile[(typeof PROJECT_PROFILE_MUTATION_COLUMNS)[number]] | null
> {
  const persistedProfile = {
    ...profile,
    socials: {
      ...profile.socials,
      // Preserve historical selected-repository data. Parse discovers public URLs only;
      // the retired integration has no remaining selection or refresh producer.
      github: existingSocials?.github ?? '',
    },
    niche_slugs: profile.niche_slugs ?? nicheSlugsForCategory(profile.category),
  };
  return Object.fromEntries(PROJECT_PROFILE_MUTATION_COLUMNS.map((column) => [
    column,
    persistedProfile[column] ?? null,
  ])) as Record<
    (typeof PROJECT_PROFILE_MUTATION_COLUMNS)[number],
    ProductProfile[(typeof PROJECT_PROFILE_MUTATION_COLUMNS)[number]] | null
  >;
}

/**
 * Upsert the 1:1 project_profiles row for a workspace (PK = workspace_id). Stores the
 * flat string fields as columns and the nested structures as JSONB, plus the model id
 * and a truncated raw scrape excerpt for debug/regeneration. parsed_at = now().
 */
export async function upsertProjectProfile(
  workspaceId: string,
  projectId: string,
  profile: ProductProfile,
  model: string,
  rawExcerpt: string,
  parseGeneration: number,
): Promise<void> {
  const admin = createAdminSupabase();

  const { data: existing, error: readError } = await admin
    .from('project_profiles')
    .select('socials')
    .eq('project_id', projectId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (readError) throw new Error(`upsertProjectProfile(${workspaceId}/${projectId}): ${readError.message}`);

  await runFactOperation({
    operation: 'profile_write', workspaceId, projectId, inputCount: 4,
  }, async () => {
    const { data, error } = await admin.rpc('merge_parsed_project_profile', {
      p_workspace_id: workspaceId,
      p_project_id: projectId,
      p_profile: buildProjectProfilePayload(
        profile,
        (existing?.socials as ProductProfile['socials'] | null | undefined) ?? null,
      ),
      p_raw_excerpt: rawExcerpt,
      p_model: model,
       
      p_parse_generation: parseGeneration,
    });
    if (error) throw new FactOperationFailure(factOperationCodeFromRpcError(error));
    return data;
  }, factOperationSummaryFromRpcData);
}

// ─── project_documents ─────────────────────────────────────────────────────────



export async function upsertProjectDocument(
  workspaceId: string,
  projectId: string,
  kind: string,
  title: string,
  contentMd: string,
  isFree: boolean,
): Promise<void> {
  const admin = createAdminSupabase();

  const { error } = await admin.from('project_documents').upsert(
    {
      workspace_id: workspaceId,
      project_id: projectId,
      kind,
      title,
      content_md: contentMd,
      is_free: isFree,
      generated_at: new Date().toISOString(),
      is_edited: false,
      edited_at: null,
    },
    { onConflict: 'project_id,kind' },
  );
  if (error) throw new Error(`upsertProjectDocument(${projectId}/${kind}): ${error.message}`);
}



export interface ProjectDocMeta {
  id: string;
  content_md: string | null;
  is_edited: boolean;
  generated_at: string | null;
}

export async function getProjectDocumentMeta(
  projectId: string,
  kind: string,
): Promise<ProjectDocMeta | null> {
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('project_documents')
    .select('id, content_md, is_edited, generated_at')
    .eq('project_id', projectId)
    .eq('kind', kind)
    .maybeSingle();
  if (error) throw new Error(`getProjectDocumentMeta(${projectId}/${kind}): ${error.message}`);
  if (!data) return null;
  return {
    id: data.id as string,
    content_md: (data.content_md as string | null) ?? null,
    is_edited: Boolean(data.is_edited),
    generated_at: (data.generated_at as string | null) ?? null,
  };
}



export async function listEditedDocKinds(projectId: string): Promise<Set<string>> {
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('project_documents')
    .select('kind')
    .eq('project_id', projectId)
    .eq('is_edited', true);
  if (error) throw new Error(`listEditedDocKinds(${projectId}): ${error.message}`);
  return new Set((data ?? []).map((r) => r.kind as string));
}

// ─── project_competitors ───────────────────────────────────────────────────────



export async function listProjectCompetitors(projectId: string): Promise<Competitor[]> {
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('project_competitors')
    .select('*')
    .eq('project_id', projectId)
    .order('rank', { ascending: true });
  if (error) throw new Error(`listProjectCompetitors(${projectId}): ${error.message}`);
  return (data ?? []).map((c, i) => {
    const reason = (c.reason as string | null) ?? '';
    const relationship = Object.hasOwn(c, 'relationship_class')
      ? (c.relationship_class as CompetitorRelationship | null)
      : undefined;
    return {
      url: (c.url as string | null) ?? '',
      name: (c.name as string | null) ?? '',
      reason,
      evidence: relationship ? reason : undefined,
      relationship,
      rank: (c.rank as number | null) ?? i + 1,
    };
  });
}

function isMissingCompetitorClass(error: { code?: string; message?: string } | null): boolean {
  const message = error?.message ?? '';
  return Boolean(
    error
      && message.includes('relationship_class')
      && (
        error.code === 'PGRST204'
        || error.code === '42703'
        || message.includes('does not exist')
      ),
  );
}

/**
 * Retrieval-specific read with an explicit schema-presence signal. Before migration 37, PostgREST
 * rejects the new column and we fall back to every stored name (the established behavior). After
 * migration, nullable legacy rows are honest unclassified values and only direct substitutes pass.
 */
export async function listProjectCompetitorRetrievalSelection(
  projectId: string,
): Promise<{ names: string[]; relationshipClassesAvailable: boolean }> {
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('project_competitors')
    .select('url, name, reason, rank, relationship_class')
    .eq('project_id', projectId)
    .order('rank', { ascending: true });

  if (!error) {
    const competitors: Competitor[] = (data ?? []).map((row, index) => ({
      url: (row.url as string | null) ?? '',
      name: (row.name as string | null) ?? '',
      reason: (row.reason as string | null) ?? '',
      relationship: (row.relationship_class as CompetitorRelationship | null) ?? null,
      rank: (row.rank as number | null) ?? index + 1,
    }));
    return {
      names: selectRetrievalCompetitorNames(competitors, true),
      relationshipClassesAvailable: true,
    };
  }

  if (!isMissingCompetitorClass(error)) {
    throw new Error(`listProjectCompetitorRetrievalSelection(${projectId}): ${error.message}`);
  }

  const competitors = await listProjectCompetitors(projectId);
  return {
    names: selectRetrievalCompetitorNames(competitors, false),
    relationshipClassesAvailable: false,
  };
}

/**
 * Replace all competitors for a workspace: delete the old set, insert the new one.
 * Each row carries url/name/reason/rank and the default status='validated'. A no-op
 * (empty list) still clears the old rows so a re-parse with zero results is honest.
 */
export async function replaceProjectCompetitors(
  workspaceId: string,
  projectId: string,
  competitors: Competitor[],
): Promise<void> {
  const admin = createAdminSupabase();

  const { error: delError } = await admin
    .from('project_competitors')
    .delete()
    .eq('project_id', projectId);
  if (delError) throw new Error(`replaceProjectCompetitors delete(${projectId}): ${delError.message}`);

  if (competitors.length === 0) return;

  const rows = competitors.map((c) => ({
    workspace_id: workspaceId,
    project_id: projectId,
    url: c.url,
    name: c.name,
    reason: c.reason,
    relationship_class: c.relationship ?? null,
    rank: c.rank,
  }));

  const { error: insError } = await admin.from('project_competitors').insert(rows);
  if (!insError) return;
  if (!isMissingCompetitorClass(insError)) {
    throw new Error(`replaceProjectCompetitors insert(${projectId}): ${insError.message}`);
  }

  // Deploy-before-migrate compatibility: retry the same rows without the not-yet-existing column.
  const legacyRows = rows.map((row) => ({
    workspace_id: row.workspace_id,
    project_id: row.project_id,
    url: row.url,
    name: row.name,
    reason: row.reason,
    rank: row.rank,
  }));
  const { error: legacyError } = await admin.from('project_competitors').insert(legacyRows);
  if (legacyError) {
    throw new Error(`replaceProjectCompetitors legacy insert(${projectId}): ${legacyError.message}`);
  }
}
