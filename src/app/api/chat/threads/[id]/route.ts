import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { deleteThread, readThread } from '@/lib/chat/store';

 
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const notFound = () => Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });

async function threadIdOf(params: Promise<{ id: string }>): Promise<string | null> {
  const { id } = await params;
  return z.uuid().safeParse(id).success ? id : null;
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const id = await threadIdOf(params);
  const thread = id ? await readThread(auth.user.id, id) : null;
  return thread ? Response.json(thread, { headers: NO_STORE }) : notFound();
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await requireExtensionRequestUser(request);
  if (auth.response) return auth.response;
  const id = await threadIdOf(params);
  const deleted = id ? await deleteThread(auth.user.id, id) : false;
  return deleted ? Response.json({ deleted: true }, { headers: NO_STORE }) : notFound();
}
