


import 'server-only';
import { z } from 'zod';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import {
  listProjects,
  createProject,
  getOwnedWorkspace,
  WorkspaceNotFoundError,
} from '@/lib/projects/mutations';
import { getDefaultProject } from '@/lib/projects/resolve';
import { requireProjectSlot, ProjectLimitError, projectLimitResponse } from '@/lib/entitlements/gate';

const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  url: z.string().url().optional().or(z.literal('')),
});

export async function GET(request: Request): Promise<Response> {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const user = auth ? auth.user : (await resolveServerAuth()).user;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });

  let workspaceId: string;
  let defaultProjectId: string;
  try {
    ({ workspaceId, projectId: defaultProjectId } = await getDefaultProject(user.id));
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError) {
      return Response.json({ projects: [], defaultProjectId: null });
    }
    throw err;
  }

  const projects = await listProjects(workspaceId);
  return Response.json({ projects, defaultProjectId });
}

export async function POST(request: Request): Promise<Response> {
  const { user } = await resolveServerAuth();
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401 });

  let body: z.infer<typeof createProjectSchema>;
  try {
    body = createProjectSchema.parse(await request.json());
  } catch {
    return Response.json({ error: 'invalid_body' }, { status: 400 });
  }

  let workspaceId: string;
  try {
    ({ id: workspaceId } = await getOwnedWorkspace(user.id));
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError) return Response.json({ error: 'workspace_not_found' }, { status: 404 });
    throw err;
  }

  // Server-side cap (one project on Free and Pro). This is the durable boundary.
  try {
    await requireProjectSlot(user.id);
  } catch (err) {
    if (err instanceof ProjectLimitError) return projectLimitResponse(err);
    throw err;
  }

  const projectId = await createProject(workspaceId, body.name, body.url || null);
  return Response.json({ projectId }, { status: 201 });
}
