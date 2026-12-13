


import { POST_AUDIT_RUN_DEFAULTS } from './defaults';
import { bigintOf } from './types';
import type {
  PostAuditPostRow,
  PostAuditReaderFailureDto,
  PostAuditRunRow,
  PostAuditSnapshotDto,
  PostAuditSnapshotProfile,
} from './types';
import type { PublicAuditFailureCode, PublicAuditProfile } from '@/lib/post-audit/public-audit-reader';

 
export type SnapshotProviderMode = PostAuditSnapshotDto['providerMode'];

interface PersistedEnvelope {
  outcome?: { status?: string; verdict?: string; reason?: string };
}



export function projectSnapshotProfile(
  profile: PublicAuditProfile | null | undefined,
  providerMode: SnapshotProviderMode,
): PostAuditSnapshotProfile | null {
  if (profile === null || profile === undefined) return null;
  return {
    handle: profile.username,
    displayName: profile.name,
    avatarUrl: profile.avatarUrl,
     
    // lets the card render the REAL banner instead of a placeholder beside a real avatar.
    bannerUrl: profile.coverUrl,
    profileUrl: providerMode === 'live' ? `https://x.com/${profile.username}` : null,
    bio: profile.bio,
    // Verbatim provider entities, or null when it sent none - the surface never invents one.
    bioUrlEntities: profile.bioUrlEntities?.length ? profile.bioUrlEntities.map((entity) => ({
      url: entity.url,
      expandedUrl: entity.expandedUrl,
      displayUrl: entity.displayUrl,
    })) : null,
    verified: profile.verified,
    location: profile.location,
    joinedAt: profile.joinedAt,
    followers: profile.followers,
    following: profile.following,
    postsCount: profile.tweets,
  };
}



const READER_FAILURE_CODES = {
  missing_key: true,
  invalid_request: true,
  network_error: true,
  http_error: true,
  provider_error: true,
  invalid_envelope: true,
  not_found: true,
  suspended: true,
  timeline_unreadable: true,
} as const satisfies Record<PublicAuditFailureCode, true>;

function isReaderFailureCode(value: unknown): value is PublicAuditFailureCode {
  return typeof value === 'string' && Object.hasOwn(READER_FAILURE_CODES, value);
}



export function projectReaderFailure(
  reader: { failure: unknown; profile: PublicAuditProfile | null } | null | undefined,
): PostAuditReaderFailureDto | null {
  if (reader === null || reader === undefined) return null;
  const failure = reader.failure;
  const code = typeof failure === 'object' && failure !== null && 'code' in failure ? failure.code : undefined;
  if (isReaderFailureCode(code)) return { code };
  const availability = reader.profile?.availability;
  if (availability === 'suspended' || availability === 'protected') return { code: availability };
  return null;
}



export type SnapshotPostSource = Pick<PostAuditPostRow, 'post_id' | 'status' | 'payload'> & {
  outcome?: Record<string, unknown> | null;
};

/** One collected post as the surface consumes it (shared by the snapshot DTO and the event). */
export function projectSnapshotPosts(posts: SnapshotPostSource[]): PostAuditSnapshotDto['posts'] {
  return posts.map((post) => {
    const envelope = (post.outcome ?? {}) as PersistedEnvelope;
    return {
      postId: post.post_id,
      status: post.status,
       
      // branch stays for the DTO consumer, but the roast binary policy never abstains -
      // an unusable answer is an ERROR post (`status: 'failed'`), so it projects nothing.
      verdict:
        post.status === 'done' && envelope.outcome?.status === 'classified'
          ? envelope.outcome.verdict
          : undefined,
      abstention:
        post.status === 'done' && envelope.outcome?.status === 'unassessed'
          ? envelope.outcome.reason
          : undefined,
      text: post.payload.text ?? '',
      permalink: post.payload.url ?? null,
      createdAt: post.payload.createdAt ?? null,
      metrics: {
        replies: post.payload.metrics?.replies ?? null,
        reposts: post.payload.metrics?.reposts ?? null,
        likes: post.payload.metrics?.likes ?? null,
        views: post.payload.metrics?.views ?? null,
      },
       
       
      // projection carries no entities and no quote, and reads as "none" - never as an
      // invented attachment. Media was already on every stored row.
      media: post.payload.media ?? [],
      urlEntities: post.payload.urlEntities?.length ? post.payload.urlEntities : null,
      quotedPost: post.payload.quotedPost ?? null,
    };
  });
}

export function buildSnapshotDto(
  run: PostAuditRunRow,
  posts: PostAuditPostRow[],
  providerMode: SnapshotProviderMode,
): PostAuditSnapshotDto {
  return {
    providerMode,
    runId: run.id,
    handle: run.handle,
    status: run.status,
    stage: run.stage,
    stopCause: run.stop_cause,
    createdAt: run.created_at,
    deadlineAt: run.deadline_at,
    versions: {
      rubric: run.rubric_version,
      model: run.model_version,
      policy: run.policy_version,
    },
    counters: {
      postsPlanned: run.posts_planned,
      postsDone: run.posts_done,
      creditsSpent: run.spent_credits,
      creditsReserved: run.reserved_credits,
      inputTokensSpent: bigintOf(run.spent_input_tokens),
      inputTokensReserved: bigintOf(run.reserved_input_tokens),
    },
    caps: {
      readerCredits: POST_AUDIT_RUN_DEFAULTS.readerCreditCap,
      evaluatorInputTokens: POST_AUDIT_RUN_DEFAULTS.evaluatorInputTokenCap,
    },
    profile: projectSnapshotProfile(run.result.reader?.profile, providerMode),
    failure: projectReaderFailure(run.result.reader),
    posts: projectSnapshotPosts(posts),
  };
}
