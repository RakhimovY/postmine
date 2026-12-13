


import { z } from 'zod';

import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import type { ResolvedServerUser } from '@/lib/services/supabase-server';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { resolveActiveProject } from '@/lib/projects/active-server';
import { ComposerDraftError, type ComposerScope } from '@/lib/composer-drafts/service';
import { multipleGifViolation } from '@/lib/composer-drafts/validation';

export type ComposerScopeResolution = { scope: ComposerScope; user: ResolvedServerUser; response?: never } | { scope?: never; user?: never; response: Response };

export async function resolveComposerScope(request?: Request): Promise<ComposerScopeResolution> {
  const auth = request ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (auth.response) return { response: auth.response };
  const project = await resolveActiveProject(auth.user.id);
  return { scope: { userId: auth.user.id, ...project }, user: auth.user };
}

/** A malformed id can never name an owned entry, so it is the same 404 as a foreign one. */
export async function entryId(params: Promise<{ id: string }>): Promise<string | null> {
  const { id } = await params;
  return z.string().uuid().safeParse(id).success ? id : null;
}

export const notFound = (): Response => Response.json({ error: 'not_found' }, { status: 404 });

/**
 * Parse a JSON body. `>1 gif` is named before the schema (which cannot represent it); any
 * other shape failure is `invalid_body`.
 */
export async function parseBody<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<{ data: T; response?: never } | { data?: never; response: Response }> {
  const raw: unknown = await request.json().catch(() => null);
  const gif = multipleGifViolation(raw);
  if (gif) return { response: Response.json({ error: gif.code, partId: gif.partId }, { status: 400 }) };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { response: Response.json({ error: 'invalid_body' }, { status: 400 }) };
  return { data: parsed.data };
}

export function composerErrorResponse(error: unknown): Response {
  if (error instanceof ComposerDraftError) {
    return Response.json({ error: error.code, ...error.body }, { status: error.status });
  }
  throw error;
}
