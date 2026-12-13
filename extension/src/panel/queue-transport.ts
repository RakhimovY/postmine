import { activeProject } from './products-transport';

type Send = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * The panel's queue transport. Schedule and slot requests name the owner's default project (GET /api/projects), because a
 * Bearer caller has no website project cookie; activity is workspace-scoped and passes through unchanged.
 */
export function queueTransport(send: Send): Send {
  return async (path, init) => {
    if (!/^\/api\/queue\/(schedule|slots)(\?|$)/.test(path) || /[?&]projectId=/.test(path)) return send(path, init);
    const id = await activeProject(send);
    if (!id) return send(path, init);
    return send(`${path}${path.includes('?') ? '&' : '?'}projectId=${encodeURIComponent(id)}`, init);
  };
}
