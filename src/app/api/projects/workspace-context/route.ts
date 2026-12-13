import { after } from 'next/server';

import { loadProjectUrl } from '@/lib/agents/feed-store';
import { recordWorkspaceVisit } from '@/lib/agents/engagement';
import { listConnections } from '@/lib/connections/list';
import { WorkspaceNotFoundError } from '@/lib/projects/mutations';
import { ProjectNotFoundError, resolveProject } from '@/lib/projects/resolve';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { canStartMixedJob } from '@/lib/selfhost-jobs';
import { maintainXVoiceOnAuthenticatedVisit } from '@/lib/tone/writer';
import { hostOf } from '@/lib/url';
import { afterTask } from '@/lib/telemetry/after-task';

 
export const maxDuration = 180;

export async function GET(request: Request): Promise<Response> {
  const { user, error } = await resolveServerAuth({ includeUserMetadata: true });
  if (error || !user) return Response.json({ error: 'unauthorized' }, { status: 401 });

  let workspaceId: string;
  let projectId: string;
  try {
    ({ workspaceId, projectId } = await resolveProject(
      user.id,
      new URL(request.url).searchParams.get('project'),
    ));
  } catch (cause) {
    if (cause instanceof WorkspaceNotFoundError || cause instanceof ProjectNotFoundError) {
      return Response.json({ error: 'not_found' }, { status: 404 });
    }
    throw cause;
  }

  if (await canStartMixedJob({ workspaceId, userId: user.id })) {
    after(afterTask('workspace-context', 'voice_maintain_failed', async () => { await maintainXVoiceOnAuthenticatedVisit(workspaceId); }));
  }
  const [connections, projectUrl] = await Promise.all([
    listConnections(workspaceId),
    loadProjectUrl(projectId),
    recordWorkspaceVisit(workspaceId).catch(() => {}),
  ]);

  const xConnection = connections.x;
  const connectedToX = Boolean(xConnection && xConnection.status !== 'expired');
  const projectHost = hostOf(projectUrl) ?? 'postmine';

  return Response.json({
    projectUrl,
    xConnection: {
      connected: connectedToX,
      author: {
        name: xConnection?.displayName
          ?? stringMetadata(user.user_metadata, 'full_name')
          ?? stringMetadata(user.user_metadata, 'name')
          ?? projectHost,
        handle: typeof xConnection?.accountRef === 'string'
          ? xConnection.accountRef.replace(/^@/, '')
          : stringMetadata(user.user_metadata, 'user_name')
            ?? stringMetadata(user.user_metadata, 'preferred_username')
            ?? projectHost,
        xAvatarUrl: typeof xConnection?.meta?.avatarUrl === 'string' ? xConnection.meta.avatarUrl : null,
      },
    },
  });
}

function stringMetadata(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim() ? value : null;
}
