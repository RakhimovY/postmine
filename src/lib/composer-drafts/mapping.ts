


import { createHash } from 'node:crypto';

import { isSimulatedXPostId } from '@/lib/services/x-publish-mode';

import {
  DEFAULT_THREAD_OPTIONS,
  type ComposerEntry,
  type ComposerEntryMetrics,
  type ComposerEntryStatus,
  type ComposerPart,
  type ComposerThreadOptions,
} from './contract';

export const ENTRY_POST_COLUMNS = [
  'id', 'status', 'draft_revision', 'source_text', 'scheduled_at', 'created_at', 'updated_at',
  'composer_parts', 'composer_title', 'composer_scratchpad', 'composer_thread_options', 'composer_last_error',
].join(',');
export const ENTRY_TARGET_COLUMNS = 'post_id,status,payload,permalink,published_at,error_code,error_message,remote_post_id,segment_state,created_at';

/** The stored part: `ComposerPart` minus photos, which live in `post_image_refs`. */
export type StoredPart = Omit<ComposerPart, 'photos'>;

export type EntryPostRow = {
  id: string;
  status: string;
  draft_revision: number | null;
  source_text: string | null;
  scheduled_at: string | null;
  created_at: string;
  updated_at: string;
  composer_parts: StoredPart[] | null;
  composer_title: string;
  composer_scratchpad: string;
  composer_thread_options: ComposerThreadOptions | null;
  /** The X error of a publication that posted nothing and returned the entry to Drafts. */
  composer_last_error: string | null;
};

export type EntryTargetRow = {
  post_id: string;
  status: string;
  payload: { segments?: string[] } | null;
  permalink: string | null;
  published_at: string | null;
  error_code: string | null;
  error_message: string | null;
  remote_post_id: string | null;
  segment_state: { kind: string; index: number; remotePostId?: string }[] | null;
  created_at: string;
};

export type EntryPhotoRow = { post_id: string; part_id: string | null; asset_id: string; alt: string; ordinal: number };
export type EntryPlanRow = { post_id: string; instant_utc: string; display_timezone: string; lifecycle: string; auto_constraints: { queueSlot?: unknown } | null };

/**
 * A deterministic RFC 4122 shaped id (name-based, SHA-1): a legacy part id, and the actionId
 * a repeated confirm of the same preview replays under.
 */
export function nameUuid(name: string): string {
  const hex = createHash('sha1').update(name).digest('hex');
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Legacy parts: the frozen target's non-empty segments, else the source text. */
export function legacyParts(post: EntryPostRow, target: EntryTargetRow | null): StoredPart[] {
  const segments = (target?.payload?.segments ?? []).filter((segment) => segment.trim() !== '');
  const texts = segments.length > 0 ? segments : [post.source_text ?? ''];
  return texts.map((text, index) => ({
    id: nameUuid(`composer-part:${post.id}:${index}`),
    text,
    gif: null,
    poll: null,
    disclosures: { paidPartnership: false, madeWithAi: false },
  }));
}

/** Photos per part in ordinal order. Legacy Post-level photos belong to the first part. */
export function partsWithPhotos(stored: StoredPart[], photos: EntryPhotoRow[]): ComposerPart[] {
  const sorted = [...photos].sort((a, b) => a.ordinal - b.ordinal);
  return stored.map((part, index) => ({
    ...part,
    photos: sorted
      .filter((photo) => photo.part_id === part.id || (photo.part_id === null && index === 0))
      .map((photo) => ({ assetId: photo.asset_id, alt: photo.alt })),
  }));
}

/** Every pre-publication status a legacy Post may carry reads as a draft. */
export const DRAFT_STATUSES = ['draft', 'pending_approval', 'changes_requested', 'approved', 'blocked'];

export function entryStatus(post: EntryPostRow, target: EntryTargetRow | null): ComposerEntryStatus {
  if (target?.status === 'failed' && target.error_code === 'native_quota_exhausted') return 'failed';
  if (DRAFT_STATUSES.includes(post.status)) return 'draft';
  if (post.status === 'scheduled') return 'scheduled';
  if (target?.status === 'published') return 'sent';
  if (target?.status === 'failed' || target?.status === 'skipped') return 'failed';
  return post.status === 'done' ? 'sent' : 'publishing';
}

const LABEL_PARTS: Intl.DateTimeFormatOptions = {
  hour: '2-digit', minute: '2-digit', hour12: true, month: 'short', day: 'numeric', weekday: 'short',
};

/** "08:57 AM - Sep 30 (Wed)" in `timeZone`; UTC when the zone is unknown. */
export function slotLabel(instantUtc: string, timeZone: string): string {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', { ...LABEL_PARTS, timeZone });
  } catch {
    format = new Intl.DateTimeFormat('en-US', { ...LABEL_PARTS, timeZone: 'UTC' });
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(instantUtc)).map((part) => [part.type, part.value]));
  return `${parts.hour}:${parts.minute} ${parts.dayPeriod} - ${parts.month} ${parts.day} (${parts.weekday})`;
}
/** The latest stored snapshot of a sent post as the entry's metrics. A counter the provider did not give stays null: never a zero. */
export function entryMetrics(latest: { views: number | null; likes: number | null; replies: number | null; reposts: number | null; quotes: number | null; bookmarks: number | null; observedAt: string } | null): ComposerEntryMetrics | null {
  if (!latest) return null;
  return { views: latest.views, likes: latest.likes, replies: latest.replies, reposts: latest.reposts, quotes: latest.quotes, bookmarks: latest.bookmarks, observedAt: latest.observedAt };
}

export function toEntry(input: {
  post: EntryPostRow;
  target: EntryTargetRow | null;
  photos: EntryPhotoRow[];
  plan: EntryPlanRow | null;
}): ComposerEntry {
  const { post, target, photos, plan } = input;
  const status = entryStatus(post, target);
  const stored = post.composer_parts ?? legacyParts(post, target);
  const livePlan = plan && plan.lifecycle !== 'canceled' ? plan : null;
  const scheduledAt = status === 'scheduled'
    ? (livePlan ? new Date(livePlan.instant_utc).toISOString() : post.scheduled_at ? new Date(post.scheduled_at).toISOString() : null)
    : null;
  return {
    id: post.id,
    revision: post.draft_revision ?? 0,
    status,
    title: post.composer_title,
    scratchpad: post.composer_scratchpad,
    parts: partsWithPhotos(stored, photos),
    threadOptions: post.composer_thread_options ?? DEFAULT_THREAD_OPTIONS,
    scheduledAt,
    scheduledLabel: scheduledAt ? slotLabel(scheduledAt, livePlan?.display_timezone ?? 'UTC') : null,
    queueSlot: Boolean(livePlan?.auto_constraints?.queueSlot && typeof livePlan.auto_constraints.queueSlot === 'object'),
    sentAt: status === 'sent' ? target?.published_at ?? null : null,
    permalink: status === 'sent' ? target?.permalink ?? null : null,
    simulated: status === 'sent' && isSimulatedXPostId(target?.remote_post_id),
    errorCode: target?.error_code === 'native_quota_exhausted' ? 'native_quota_exhausted' : null,
    error: status === 'failed'
      ? (target?.error_code === 'native_quota_exhausted' ? null : target?.error_message ?? target?.error_code ?? null)
      : status === 'draft' ? post.composer_last_error : null,
    createdAt: post.created_at,
    updatedAt: post.updated_at,
  };
}
