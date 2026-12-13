import { z } from 'zod';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { downloadKlipyGif } from '@/lib/services/klipy-media';
import { PublishError } from '@/lib/platforms/types';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ url: z.string() }).strict();

export async function POST(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const resolution = await resolveRepliesAccount(auth?.user);
  if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  if (resolution.kind !== 'connected') return Response.json({ error: resolution.kind }, { status: 403, headers: NO_STORE });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_body' }, { status: 400, headers: NO_STORE });
  try {
    const bytes = await downloadKlipyGif(parsed.data.url);
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      headers: { ...NO_STORE, 'Content-Type': 'image/gif', 'Content-Disposition': 'attachment; filename="reply.gif"', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch (error) {
    return Response.json({ error: error instanceof PublishError ? error.code : 'gif_download_failed' }, {
      status: error instanceof PublishError && error.kind === 'permanent' ? 400 : 502, headers: NO_STORE,
    });
  }
}
