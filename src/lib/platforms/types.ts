import type { PublicationIntent } from '@/lib/posts/schedule-wire';
import type { GenerationToneProvenance } from '@/lib/tone/provenance';
import type { FrozenPostImage, PostImageScope } from '@/lib/post-images';
import type { NativePlan, NativePlanPart } from '@/lib/publish-core/native-plan';
import type { XCreatePostArgs } from '@/lib/services/x';

export type Platform = 'x';
export type StepKind = 'main' | 'segment' | 'first_comment';
export interface PublishedStep {
  kind: StepKind;
  index: number;
  remotePostId?: string;
  permalink?: string;
  spendCents?: number; // per-step paid-API cost (X); orchestrator accumulates into usage_counters.x_spend_cents
  

  productLinkWithheld?: true;
}
export interface TargetPayload {
  text?: string;
  segments?: string[];
  firstComment?: string;
  /**
   * X-only: the per-X link is routed to the first reply rather than the body.
   * Stored in the per-target JSON payload so retries preserve the routing.
   */
  xLink?: string;
  /**
   * Composer-owned Posts preserve their exact reviewed body, including a URL already in the text.
   * Legacy/adapt payloads omit this flag and retain the URL-to-reply server guard.
   */
  preserveBodyLinks?: boolean;
  

  publicationIntent?: PublicationIntent;
  /** Content-free canonical voice source used for the latest AI adaptation. */
  voiceProvenance?: GenerationToneProvenance;
  language: string;
  mediaPaths?: string[];
  privateMedia?: PostImageScope & { postId: string; revision: number; images: FrozenPostImage[] };
  

  gif?: { url: string };
  

  xParts?: XPayloadPart[];
  xThreadOptions?: XThreadOptions;
  /** Owner scope of the private photo assets referenced by `xParts[].photos`. */
  xPartsScope?: PostImageScope & { postId: string; revision: number };
}
/** Same shape as the composer contract's `ComposerPoll` (2..4 options, 5..10080 minutes). */
export interface XPartPoll {
  options: string[];
  durationMinutes: number;
}
/** Same shape as the composer contract's `ComposerThreadOptions`. */
export interface XThreadOptions {
  autoNumber: boolean;
  /** Append the permalink of part 1 on a new line of the last part. */
  finisher: boolean;
}
export interface XPayloadPart {
  partId: string;
  text: string;
  photos?: FrozenPostImage[];
  gif?: { url: string };
  poll?: XPartPoll;
  paidPartnership?: boolean;
  madeWithAi?: boolean;
}
export interface SocialAccountRow {
  id: string;
  workspace_id: string;
  platform: Platform;
  account_ref: string;
  display_name: string;
  language: string;
  encrypted_credentials: string;
  status: 'ok' | 'expiring' | 'expired';
  token_expires_at: string | null;
  disconnected_at: string | null;
  meta: Record<string, unknown>;
}

export type PublishErrorKind = 'transient' | 'permanent' | 'auth';
export class PublishError extends Error {
  /**
   * Originating upstream HTTP status when this error WRAPS an HTTP failure (e.g. the X
   * token-refresh endpoint returning 4xx/5xx). Diagnostic ONLY - callers branch on
   * `kind`/`code`, never on this - so it stays optional and additive. Lets a caller that
   * needs the precise status (the avatar backfill's token_refresh log line) surface it
   * without re-deriving it from the message string.
   */
  status?: number | null;
  constructor(
    public kind: PublishErrorKind,
    public code: string,
    message: string,
    public retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'PublishError';
  }
}
export interface PublishDispatch {
  /** Frozen adapter plan admitted before any post-creating call. */
  plan?: NativePlan;
  beforeStep(kind: StepKind, index: number, part: NativePlanPart, args: XCreatePostArgs): Promise<void>;
  rejectedStep(code: 'x_auth' | 'x_bad_request' | 'x_duplicate' | 'x_rate_limited'): Promise<void>;
}
export interface PlatformAdapter {
  meta: {
    id: Platform;
    charLimit(account: SocialAccountRow): number;
    maxImages: number;
    supportsChain: boolean;
    supportsFirstComment: boolean;
    supportsTitle: boolean;
    supportsTags: boolean;
    requiresPublicMediaUrl: boolean;
  };
  validate(payload: TargetPayload, account: SocialAccountRow): string[]; // human-readable issues, [] = ok
  // Executes the step plan, SKIPPING steps already in `completed`; MUST call onStep after each platform API success.
  // remote_post_id/permalink for the target = first step's values.
  publish(
    payload: TargetPayload,
    account: SocialAccountRow,
    completed: PublishedStep[],
    onStep: (s: PublishedStep) => Promise<void>,
    dispatch?: PublishDispatch,
  ): Promise<void>;
}

 
// The effective char limit is NOT a hardcoded constant: it depends on the
// connected account's tier. Today only X changes its post length by tier
// (Premium long-posts), and the signal is read from the account, never assumed.

/** X free-tier post limit (weighted characters). */
export const X_LIMIT_FREE = 280;
/** X paid-tier (Basic / Premium / Premium+) long-post limit (weighted characters). */
export const X_LIMIT_PREMIUM = 25000;

/**
 * The X `subscription_type` values that count as a PAID tier (long posts unlocked).
 * Compared trimmed + lower-cased against this set.
 */
const X_PAID_SUBSCRIPTION_TYPES = new Set(['basic', 'premium', 'premiumplus']);
/** The X `subscription_type` value for a FREE account (no paid subscription). */
const X_FREE_SUBSCRIPTION_TYPE = 'none';
/** De-dupes the unrecognized-tier warning so an unknown value logs at most once. */
const warnedUnknownXTiers = new Set<string>();



export function isXPremium(account: Pick<SocialAccountRow, 'meta'>): boolean {
  const meta = account.meta ?? {};
  if (meta.is_premium === true) return true;
  const raw = meta.subscription_type;
  if (typeof raw !== 'string') return false;
  const sub = raw.trim().toLowerCase();
  if (sub === '' || sub === X_FREE_SUBSCRIPTION_TYPE) return false;
  if (X_PAID_SUBSCRIPTION_TYPES.has(sub)) return true;
  // Unknown non-empty value: stay on the safe free default, but surface it once so
  // a new X tier shows up in logs instead of being silently capped at 280.
  if (!warnedUnknownXTiers.has(sub)) {
    warnedUnknownXTiers.add(sub);
    console.warn(
      `[isXPremium] Unrecognized X subscription_type "${raw}"; treating as free (280). ` +
        'Known values: None (free); Basic/Premium/PremiumPlus (paid, 25K).',
    );
  }
  return false;
}

/**
 * The effective char limit for a platform GIVEN the connected account's tier.
 * Single entry point used by the adapt prompt builder and the publish-side
 * validators so the limit selection (plan-aware) lives in exactly one place.
 */
export function effectiveCharLimit(platform: Platform, account: SocialAccountRow): number {
  return CAPS[platform].charLimit(account);
}

// Capability matrix: single source of truth for meta values shared by fake and real adapters.
export type PlatformMeta = PlatformAdapter['meta'];

export const CAPS: Record<Platform, PlatformMeta> = {
  x: {
    id: 'x',
    charLimit: (account: SocialAccountRow) =>
      isXPremium(account) ? X_LIMIT_PREMIUM : X_LIMIT_FREE,
    maxImages: 4,
    supportsChain: true,
    supportsFirstComment: true,
    supportsTitle: false,
    supportsTags: false,
    requiresPublicMediaUrl: false,
  },
};
