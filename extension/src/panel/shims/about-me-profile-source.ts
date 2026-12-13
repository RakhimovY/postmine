import { TabMemoryScopeError } from '../../../../src/components/dash/tab-memory';

/** Panel build of the About You read: the owner's project context through GET /api/context on the panel fetch wrapper, never the browser Supabase client. */
export async function readProjectAboutMe(projectId: string): Promise<string> {
  const response = await fetch(`/api/context?projectId=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
  if (response.status === 401 || response.status === 403) throw new TabMemoryScopeError(response.status);
  if (!response.ok) throw new Error('context_unavailable');
  const payload = (await response.json()) as { sections: { aboutYou: { text: string | null } } };
  return payload.sections.aboutYou.text ?? '';
}
