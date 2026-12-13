import { z } from 'zod';

type Send = (path: string, init?: RequestInit) => Promise<Response>;

const projectsSchema = z.object({ defaultProjectId: z.string().nullable() });

/** The default project of the current owner, read per request: a cache would outlive an account change in the same panel. */
export async function activeProject(send: Send): Promise<string | null> {
  try {
    const response = await send('/api/projects', { cache: 'no-store' });
    if (!response.ok) return null;
    return projectsSchema.parse(await response.json()).defaultProjectId;
  } catch {
    return null;
  }
}

/**
 * The panel's /api/products transport. The collection read and create need an explicit project for the extension's Bearer
 * request, and the panel has no website scope to supply it: a collection request without one carries the default project
 * of GET /api/projects for the owner the request is sent for. Item routes name their product and need no project.
 */
export function productsTransport(send: Send): Send {
  return async (path, init) => {
    const collection = /^\/api\/products(\?|$)/.exec(path);
    if (!collection || /[?&]project=/.test(path)) return send(path, init);
    const id = await activeProject(send);
    if (!id) return send(path, init);
    return send(`${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(id)}`, init);
  };
}
