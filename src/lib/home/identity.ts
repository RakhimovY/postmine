 
import 'server-only';
import { createHash } from 'node:crypto';
import type { RepliesScope } from '@/lib/replies/store';
import type { FeedQuotedTweet } from '@/lib/feeds/post';
import type { ReplyContextMedia } from '@/lib/replies/contract';
import { xIdSchema, type Available, type HomeKind, type InternalCandidate } from './contract';

function hashTuple(domain: string, fields: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify([domain, fields])).digest('hex');
}
function taggedText(value: string | null | undefined): readonly unknown[] {
  return value == null ? ['unavailable'] : value === '' ? ['empty'] : ['present', value];
}
function mediaTuple(media: readonly ReplyContextMedia[] | null | undefined): readonly unknown[] {
  if (media == null) return ['unavailable'];
  if (media.length === 0) return ['empty'];
  return ['present', media.map((item) => [taggedText(item.type), taggedText(item.url), taggedText(item.previewImageUrl), taggedText(item.altText)])];
}
function quoteTuple(quote: Available<FeedQuotedTweet>): readonly unknown[] {
  if (quote.state !== 'present') return [quote.state];
  const post = quote.value;
  return ['present', [['present', xIdSchema.parse(post.id)], taggedText(post.author.id), taggedText(post.text),
    post.media.length === 0 ? ['empty'] : ['present', post.media.map((media) => [taggedText(media.media_key), taggedText(media.type),
      taggedText(media.url), taggedText(media.preview_image_url), taggedText(media.alt_text)])]]];
}
/** Permanent account-scoped X identity: no kind/source/handle/day/project/content. */
export function homeTargetKey(scope: RepliesScope, targetId: string): string {
  return hashTuple('home-v1/target', [taggedText(scope.userId), taggedText(scope.workspaceId),
    ['present', xIdSchema.parse(scope.xAccountId)], ['present', xIdSchema.parse(targetId)]]);
}
/** Content only. Canonical observation/manifest/coverage/metric fields are never serialized. */
export function homeContentRevision(candidate: InternalCandidate): string {
  if (candidate.source === 'mentions') {
    const manifest = candidate.conversation;
    const nodeTuple = (node: { id: string; authorId: string | null; availableText: string | null }, media: readonly ReplyContextMedia[] | null | undefined) =>
      [['present', xIdSchema.parse(node.id)], taggedText(node.authorId), taggedText(node.availableText), mediaTuple(media)];
    // Manifest nodes do not carry media; use actual canonical stored posts when available.
    return hashTuple('home-v1/content/mentions', [nodeTuple(manifest.root, manifest.root.mediaMetadata),
      manifest.ancestors.length === 0 ? ['empty'] : ['present', manifest.ancestors.map((node) =>
        nodeTuple(node, candidate.conversationPosts.find((post) => post.id === node.id)?.media))],
      nodeTuple(manifest.target, manifest.target.id === manifest.root.id ? manifest.root.mediaMetadata
        : candidate.conversationPosts.find((post) => post.id === manifest.target.id)?.media)]);
  }
  if (candidate.source === 'niche' || candidate.source === 'lead') {
    const post = candidate.canonical;
    return hashTuple('home-v1/content/niche', [['present', xIdSchema.parse(post.id)], taggedText(post.author.id), taggedText(post.text),
      quoteTuple(post.quoted_tweet ? { state: 'present', value: post.quoted_tweet } : { state: 'empty' }),
      post.media.length === 0 ? ['empty'] : ['present', post.media.map((media) => [taggedText(media.media_key), taggedText(media.type),
        taggedText(media.url), taggedText(media.preview_image_url), taggedText(media.alt_text)])]]);
  }
  const post = candidate.canonical;
  const media = candidate.media;
  return hashTuple('home-v1/content/own', [['present', xIdSchema.parse(post.postId)], ['present', xIdSchema.parse(candidate.scope.xAccountId)],
    taggedText(post.text), quoteTuple(candidate.quote),
    // OwnPost stores quote IDs even when quoted text was not loaded.
    taggedText(post.quotedPostId), taggedText(post.quotedAuthorId),
    media.state !== 'present' ? [media.state] : mediaTuple(media.value)]);
}
/** Revision identity only; never creates a new initial claim or authorizes another dispatch. */
export function homePreparationKey(targetKey: string, contentRevision: string, contextFingerprint: string, kind: HomeKind): string {
  return hashTuple('home-v1/preparation', [taggedText(targetKey), taggedText(contentRevision), taggedText(contextFingerprint), ['present', kind]]);
}
