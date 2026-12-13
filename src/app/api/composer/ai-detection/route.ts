import { z } from 'zod';

import { detectAiTells } from '@/lib/ai-detection/service';
import { resolveComposerScope } from '../drafts/_lib';



export const maxDuration = 60;

const requestSchema = z.object({
  draftId: z.string().uuid(),
  partId: z.string().uuid(),
  text: z.string(),
}).strict();

const NO_STORE = { 'Cache-Control': 'private, no-store' };

const STATUS = {
  not_found: 404,
  text_too_long: 413,
  detection_busy: 503,
  detection_unavailable: 503,
} as const;

export async function POST(request: Request): Promise<Response> {
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });

  const outcome = await detectAiTells(owner.scope, parsed.data);
  if (outcome.ok) return Response.json(outcome.result, { headers: NO_STORE });
  return Response.json({ error: outcome.error }, { status: STATUS[outcome.error], headers: NO_STORE });
}
