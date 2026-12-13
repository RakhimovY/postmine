import { resolveComposerScope } from '@/app/api/composer/drafts/_lib';
import type { StudioScope } from '@/lib/post-studio/writers';

/** The signed-in user's active project for a Post Studio request: the Bearer extension caller or the website session. */
export async function resolveStudioScope(request: Request): Promise<{ scope: StudioScope; response: null } | { scope: null; response: Response }> {
  const resolved = await resolveComposerScope(request);
  if (resolved.response) return { scope: null, response: resolved.response };
  return { scope: resolved.scope, response: null };
}

 
export const studioHeaders = { 'Cache-Control': 'private, no-store' };

/** The page cursor is the offset of the next page: digits only. Null = invalid. */
export function studioOffset(cursor: string | undefined): number | null {
  if (cursor === undefined) return 0;
  return /^\d{1,9}$/.test(cursor) ? Number(cursor) : null;
}
