import 'server-only';
import { cache } from 'react';
import { cookies } from 'next/headers';
import { PM_PROJECT_COOKIE } from '@/lib/projects/active-cookie';
import { loadProfile } from '@/lib/agents/feed-store';
import { listFacts } from '@/lib/facts/store';
import { getDefaultProject, resolveOwnedProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveGenerationToneContext } from '@/lib/tone/generation-context';
import { readAuthorMemoryForScope } from '@/lib/x-analytics/author-memory';
import { readOnboardingContext } from './onboarding';
import { projectAiContext } from './projection';
import { AiContextUnavailableError, type AiContext, type AiContextScope, type AiProduct } from './types';
import { PRODUCT_LIMIT } from '@/lib/products/shared';

export async function resolveAiContextScope(userId: string, expectedWorkspaceId?: string): Promise<AiContextScope> {
  const project = await getDefaultProject(userId);
  if (expectedWorkspaceId && project.workspaceId !== expectedWorkspaceId) throw new AiContextUnavailableError();
  return { userId, ...project };
}

/** Request-only admission snapshot; background/lease callers retain the default entry above. */
export const resolveRequestAiContextScope = cache(async (
  userId: string, expectedWorkspaceId?: string,
): Promise<AiContextScope> => {
  try {
    const projectId = (await cookies()).get(PM_PROJECT_COOKIE)?.value.trim();
    let project;
    if (projectId) {
      try {
        project = await resolveOwnedProject(userId, projectId);
      } catch (error) {
        if (!(error instanceof ProjectNotFoundError)) throw error;
        project = await getDefaultProject(userId);
      }
    } else {
      project = await getDefaultProject(userId);
    }
    if (expectedWorkspaceId && project.workspaceId !== expectedWorkspaceId) throw new AiContextUnavailableError();
    return { userId, ...project };
  } catch {
    throw new AiContextUnavailableError();
  }
});
export type AiContextDeps = {
  readProfile: typeof loadProfile;
  readFacts: typeof listFacts;
  readTone: typeof resolveGenerationToneContext;
  readOnboarding: typeof readOnboardingContext;
  createAdmin: typeof createAdminSupabase;
  readMemory: typeof readAuthorMemoryForScope;
  readProducts: typeof readProducts;
};
const defaultDeps: AiContextDeps = {
  get readProfile() { return loadProfile; },
  get readFacts() { return listFacts; },
  get readTone() { return resolveGenerationToneContext; },
  get readOnboarding() { return readOnboardingContext; },
  get createAdmin() { return createAdminSupabase; },
  get readMemory() { return readAuthorMemoryForScope; },
  get readProducts() { return readProducts; },
};

/** The project's ready products: Main first, then by position, at most PRODUCT_LIMIT; the latest 3 update lines each. */
export async function readProducts(projectId: string): Promise<AiProduct[]> {
  const { data, error } = await createAdminSupabase().from('products')
    .select('is_main, name, url, description, audience, problem, updates, always_link')
    .eq('project_id', projectId).eq('read_status', 'ready')
    .order('is_main', { ascending: false }).order('position', { ascending: true }).limit(PRODUCT_LIMIT);
  if (error) throw new Error('products_read');
  return ((data ?? []) as unknown as {
    is_main: boolean; name: string | null; url: string; description: string | null; audience: string | null;
    problem: string | null; updates: string | null; always_link: boolean;
  }[]).map((row) => ({
    main: row.is_main, name: row.name, url: row.url, description: row.description, audience: row.audience, problem: row.problem,
    updates: (row.updates ?? '').split('\n').map((line) => line.trim()).filter(Boolean), alwaysLink: row.always_link,
  }));
}

/** No cache, providers, jobs or writes: each generation resolves one fresh persisted snapshot. */
export async function readAiContext(scope: AiContextScope, deps: AiContextDeps = defaultDeps): Promise<AiContext> {
  try {
    const [profile, facts, onboarding, authorMemory, products] = await Promise.all([
      deps.readProfile(scope.workspaceId, scope.projectId),
      deps.readFacts(scope.projectId, scope.workspaceId),
      deps.readOnboarding(scope, deps.createAdmin()),
      deps.readMemory(scope),
      deps.readProducts(scope.projectId),
    ]);
    // Preserve the underlying tone resolver's existing honest fallback and provenance.
    const tone = await deps.readTone(scope.workspaceId, profile ?? undefined);
    const { profileState, ...signals } = onboarding;
    const aboutMe = profile?.aboutMe || null;
    const sections = {
      ...signals,
      customRules: profile?.customRules ?? null,
      authorMemory,
      aboutYou: { text: aboutMe, source: 'canonical_profile' as const,
        state: aboutMe ? 'confirmed' as const : profileState === 'skipped' ? 'skipped' as const : 'absent' as const },
    };
    const values = { scope, profile, facts, tone, sections, products };
    return { ...values, ...projectAiContext(values) };
  } catch {
    throw new AiContextUnavailableError();
  }
}
