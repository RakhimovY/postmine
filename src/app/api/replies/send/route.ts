import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { resolveProject, ProjectNotFoundError } from '@/lib/projects/resolve';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { sendInlineReply } from '@/lib/composer/inline-reply';
import { isKlipyGifUrl } from '@/lib/services/klipy-media';

const schema = z.object({
  projectId: z.string().uuid(), targetPostId: z.string().regex(/^\d{1,20}$/),
  text: z.string().refine((text) => text.trim().length > 0),
  imageUploadId: z.string().uuid().optional(), idempotencyKey: z.string().uuid(),
   
  gifUrl: z.string().max(2048).refine(isKlipyGifUrl).nullish(),
}).strict().refine((body) => !(body.gifUrl && body.imageUploadId), { path: ['gifUrl'] });

export async function POST(request: Request): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const invalidImage = parsed.error.issues.some((issue) => issue.path[0] === 'imageUploadId')
      || (body && typeof body === 'object' && ('imageUrl' in body || 'mediaPaths' in body));
    const invalidGif = parsed.error.issues.some((issue) => issue.path[0] === 'gifUrl');
    return Response.json({ error: invalidGif ? 'invalid_gif' : invalidImage ? 'invalid_image' : 'invalid_body' }, { status: 400 });
  }
  try {
    const project = await resolveProject(auth.user.id, parsed.data.projectId);
    return await sendInlineReply({ ...parsed.data, ...project, userId: auth.user.id }, auth.user);
  } catch (error) {
    const missing = error instanceof ProjectNotFoundError || error instanceof WorkspaceNotFoundError;
    return Response.json({ error: missing ? 'project_not_found' : 'reply_send_unavailable' }, { status: missing ? 404 : 503 });
  }
}
