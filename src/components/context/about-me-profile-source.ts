import { createBrowserSupabase } from '@/lib/services/supabase';
import { TabMemoryScopeError } from '@/components/dash/tab-memory';

/** The About You text of a project, read with the browser client (RLS). The extension panel build swaps this module for an API read (extension/src/panel/shims). */
export async function readProjectAboutMe(projectId: string): Promise<string> {
  const { data, error, status } = await createBrowserSupabase().from('project_profiles')
    .select('onboarding').eq('project_id', projectId).maybeSingle();
  if (status === 401 || status === 403) throw new TabMemoryScopeError(status);
  if (error) throw error;
  const onboarding = data?.onboarding;
  return onboarding && typeof onboarding === 'object' && 'about_me' in onboarding
    && typeof onboarding.about_me === 'string' ? onboarding.about_me : '';
}
