 

import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import { isMissingColumn } from '@/lib/services/supabase-errors';
import { productProfileSchema, type ProductProfile } from '@/lib/projects/project-body-schema';
import { nicheSlugSchema } from './content-contracts';

/** Load and parse the project's ProductProfile (the generation truth source). */
export const PROJECT_PROFILE_SELECT_COLUMNS = [
  'name', 'tagline', 'one_liner', 'description', 'category', 'icp', 'value_prop',
  'primary_search_evidence', 'features', 'pricing', 'brand_voice', 'socials',
  'pain_terms', 'competitor_names', 'niche_slugs',
] as const;

 
// extraction schema extends productProfileSchema, so the column stays outside it.
export const PROJECT_PROFILE_METADATA_COLUMNS = ['parsed_at', 'updated_at', 'user_edited_fields', 'find_keywords', 'context_custom_rules'] as const;

export type LoadedProductProfile = ProductProfile & {
  profileAsOf: string | null;
  userEditedFields?: string[];
  find_keywords: string[];
  aboutMe: string | null;
  customRules: string | null;
};

/** A failed canonical read is not a successfully absent profile. No raw DB error escapes. */
export class ProjectProfileUnavailableError extends Error {
  constructor() { super('context_unavailable'); this.name = 'ProjectProfileUnavailableError'; }
}

export async function loadProfile(workspaceId: string, projectId: string): Promise<LoadedProductProfile | null> {
  const admin = createAdminSupabase();
  const query = (columns: string) => admin
    .from('project_profiles')
    .select(columns)
     
    .eq('workspace_id', workspaceId)
    .eq('project_id', projectId)
    .maybeSingle();
  let selectedColumns = [
    ...PROJECT_PROFILE_SELECT_COLUMNS,
    ...PROJECT_PROFILE_METADATA_COLUMNS,
    'onboarding',
  ] as string[];
  let { data, error } = await query([...selectedColumns].join(', '));
  for (const additiveColumn of ['primary_search_evidence', 'niche_slugs', 'user_edited_fields']) {
    if (!isMissingColumn(error, additiveColumn)) continue;
    selectedColumns = selectedColumns.filter((column) => column !== additiveColumn);
    ({ data, error } = await query(selectedColumns.join(', ')));
  }
  if (error) throw new ProjectProfileUnavailableError();
  if (!data) return null;
  // SQL NULL is the persisted form of optional evidence; keep the app contract as `undefined`.
  const profileRow: Record<string, unknown> = { ...(data as unknown as Record<string, unknown>) };
  const aboutMe = typeof profileRow.onboarding === 'object' && profileRow.onboarding !== null
    && 'about_me' in profileRow.onboarding && typeof profileRow.onboarding.about_me === 'string'
    ? profileRow.onboarding.about_me : null;
  delete profileRow.onboarding;
  const storedRules = profileRow.context_custom_rules;
  if (storedRules !== null && typeof storedRules !== 'string') throw new ProjectProfileUnavailableError();
  const customRules = storedRules === null ? null : storedRules.trim() || null;
  delete profileRow.context_custom_rules;
  const profileAsOf = typeof profileRow.parsed_at === 'string'
    ? profileRow.parsed_at
    : typeof profileRow.updated_at === 'string'
      ? profileRow.updated_at
      : null;
  const userEditedFields = Array.isArray(profileRow.user_edited_fields)
    ? profileRow.user_edited_fields.filter((field): field is string => typeof field === 'string')
    : [];
  const findKeywords = Array.isArray(profileRow.find_keywords)
    ? profileRow.find_keywords.filter((keyword): keyword is string => typeof keyword === 'string')
    : [];
  delete profileRow.parsed_at;
  delete profileRow.updated_at;
  delete profileRow.user_edited_fields;
  delete profileRow.find_keywords;
  // SQL NULL is how an unwritten profile column persists, but zod `.default()` only fires on
  // `undefined`. Dropping nulls lets every defaulted column fall back instead of throwing: the
  // onboarding create branch inserts a row without brand_voice/socials, and parsing that row
   
  for (const column of Object.keys(profileRow)) {
    if (profileRow[column] === null) delete profileRow[column];
  }
  if (Array.isArray(profileRow.niche_slugs)) {
    profileRow.niche_slugs = profileRow.niche_slugs.flatMap((raw) => {
      const parsed = nicheSlugSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
  }
  try {
    return { ...productProfileSchema.parse(profileRow), profileAsOf, userEditedFields, find_keywords: findKeywords, aboutMe, customRules };
  } catch {
    throw new ProjectProfileUnavailableError();
  }
}

 


export async function loadProjectUrl(projectId: string): Promise<string> {
  const admin = createAdminSupabase();
  const { data } = await admin.from('projects').select('url').eq('id', projectId).maybeSingle();
  return (data?.url as string | null) ?? '';
}
