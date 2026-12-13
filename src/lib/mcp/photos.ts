import { resolveProject } from '@/lib/projects/resolve';
import { readComposerAssetPreviews } from '@/lib/services/post-images';
import type { PostImageScope } from '@/lib/post-images';
import type { McpCall } from './tools';



export type PostPhoto = { assetId: string; previewUrl: string };

export async function scopeOf(call: McpCall): Promise<PostImageScope> {
  const project = await resolveProject(call.userId, call.projectId);
  return { userId: call.userId, workspaceId: project.workspaceId, projectId: project.projectId };
}

/** The photos of each post, in the order the posts give them. One read for all the posts; a photo that is not ready is left out. */
export async function photosOf(call: McpCall, photoIds: string[][]): Promise<PostPhoto[][]> {
  const previews = await readComposerAssetPreviews(await scopeOf(call), photoIds.flat());
  return photoIds.map((ids) => ids.flatMap((assetId) => (previews[assetId] ? [{ assetId, previewUrl: previews[assetId].url }] : [])));
}
