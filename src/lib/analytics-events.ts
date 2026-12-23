


import type { Platform } from '@/lib/platforms/types';
import type { MonthlyPlan } from '@/lib/services/polar';

/** Authentication methods recorded by the shared login funnel. */
export type AuthAnalyticsProvider = 'x';

/** The scalar value types Vercel Web Analytics accepts in event props. */
export type AllowedPropertyValue = string | number | boolean | null | undefined;

/** Props of an event that has none of its own. */
export type NoOwnProps = Record<never, never>;

/** Version of the prop shape. Every event carries it; bump when a prop changes meaning. */
export const ANALYTICS_SCHEMA_VERSION = 1;

/** Feature areas for the shared `feature` prop. Extend when a new area starts tracking. */
export type AnalyticsFeature =
  | 'auth'
  | 'billing'
  | 'connections'
  | 'dash'
  | 'onboarding'
  | 'post_studio'
  | 'publish'
  | 'workspace'
  | 'x_circle';

/** AI actions the server counts, one per generation route (`ai_action.feature`). */
export type AiActionFeature = 'rewrite' | 'remix' | 'reply_generate' | 'reply_improve' | 'dictation';

/**
 * Props every event may carry (all optional). `schema_version` is added by the
 * wrapper, so callers may not pass it.
 */
export type AnalyticsCommonProps = {
  feature?: AnalyticsFeature;
  /** What the user or system did, per feature (free enum; keep it short). */
  action?: string;
  /** Where it happened, per feature (free enum; keep it short). */
  surface?: string;
  /** Onboarding step or mission id. */
  step_id?: string;
  result?: 'ok' | 'fail' | 'refused' | 'skip' | 'start' | 'cancel';
  /** Short machine code, never a message. */
  error_code?: string | null;
  duration_ms?: number;
  schema_version?: never;
};

/** Onboarding steps the tracker names. `complete` is the completion screen (never viewed). */
export type OnboardingStepId = 'writing_dna' | 'profile' | 'product' | 'creators' | 'extension' | 'complete';

/**
 * The single source of truth for the event taxonomy: event name → own prop shape.
 * Adding an event = adding a line here; the wrappers are typed off this map.
 */
export type AnalyticsEventMap = {
  // ── Dashboard ───────────────────────────────────────────────────────────────
  /** Dashboard tab shown (client). Emitted on each change of tab, or of nav item on Posts, including the first render. */
  dash_tab_viewed: {
    tab: 'posts' | 'website' | 'profile' | 'feeds' | 'analytics' | 'myReplies' | 'postStudio';
    /** The nav item that owns the view: Home, Queue or Mentions on Posts. */
    nav?: 'home' | 'queue' | 'analytics' | 'feeds' | 'mentions' | 'myReplies' | 'context' | 'postStudio';
  };
  /** Post Studio writers list state (client). */
  post_studio_writers_state: { state: 'skeleton' | 'shown' | 'empty' | 'error' };
  /** Post Studio writer run finished (server, run finish): done or failed; error_code is the run's code. */
  post_studio_run: { state: 'done' | 'failed'; error_code: string | null };
  /** Post Studio list state, emitted when a list's state changes. */
  post_studio_list: {
    list: 'review' | 'history' | 'runs';
    state: 'skeleton' | 'shown' | 'empty' | 'error';
  };
  /** Daily batch state (client). */
  post_studio_daily: { state: 'skeleton' | 'shown' | 'empty' | 'error' };

  // ── X Circle (public page). Never a handle or name. ─────────────────────────
  /** A circle run started (client). */
  circle_started: NoOwnProps;
  /** A run ended (client), once; a superseded run sends none. */
  circle_finished: { result: 'ok' | 'fail'; error_code?: string; duration_ms: number };
  /** The picture was copied, downloaded or taken to an X post (client). */
  circle_shared: { action: 'copy' | 'download' | 'post' };
  /** A sign-in link on the page was clicked (client, intent). */
  cta_clicked: { surface: 'x_circle'; action: 'finished' | 'shared' | 'bottom' };

  // ── Auth ────────────────────────────────────────────────────────────────────
  /** User clicked a sign-in button (client, intent). */
  login_started: { provider: AuthAnalyticsProvider };
  /** Authenticated session established (OAuth callback success). Fires on every sign-in. */
  login: { provider: AuthAnalyticsProvider };
  /** A brand-new account's first authenticated session (no workspace yet). Fires once. */
  sign_up: { provider: AuthAnalyticsProvider };
  /** User signed out. */
  logout: NoOwnProps;

  // ── Workspace ───────────────────────────────────────────────────────────────
  /** Browser timezone captured for the workspace (scheduling correctness). */
  timezone_captured: NoOwnProps;

  // ── Connections ─────────────────────────────────────────────────────────────
  /** A platform account was disconnected (server outcome). */
  disconnect_platform: {
    platform?: Platform;
    accounts_updated?: number;
    targets_skipped?: number;
  };
  /** X connect finished (server, OAuth callback). */
  connect_platform: { platform: Platform };
  /** X connect failed (server, OAuth callback). `error_code` is the finish code. */
  connect_platform_failed: { platform: Platform };

  // ── Publishing ──────────────────────────────────────────────────────────────
  /** Terminal outcome for ONE platform target (server). `error_code` is the common prop. */
  publish_result: {
    platform: Platform;
    status: 'published' | 'failed' | 'skipped';
    attempt?: number;
  };

  // ── Composer, AI and context ────────────────────────────────────────────────
  /** A composer draft was created (server, POST success). Autosave edits never count. */
  compose_post: { has_media: boolean };
  /** A draft was confirmed into a queue slot (server). `lead_time_min`: minutes from now to the slot. */
  schedule_post: { lead_time_min: number };
  /** The queue schedule was saved (server, PUT success). `slots`: schedule rows saved. */
  queue_schedule_saved: { slots: number };
  /** An AI action ran (server). `error_code` names a refusal (insufficient_credits, no_product) or a technical failure. */
  ai_action: { feature: AiActionFeature; has_thoughts?: boolean };
  /** Style Guide detected from X (server). `insufficient`: the owner had too few posts to detect one. */
  tone_detected: { sources: number; insufficient: boolean };
  /** About You was confirmed (server, confirm path). */
  about_me_confirmed: NoOwnProps;
  /** A product was added (server, create success). */
  product_added: NoOwnProps;
  /** A Post Studio writer was created (server, create success). */
  writer_created: NoOwnProps;

  // ── Billing ─────────────────────────────────────────────────────────────────
  /** Checkout redirect to Polar started. */
  checkout_started: { product: MonthlyPlan; interval: 'm' | 'y' };
  /** A verified paid create/update receipt was admitted. */
  upgrade: { plan: string; status: string };
  /** Subscription entered a trial (once per trial, on the transition into `trialing`). */
  trial_started: { plan: string };
  /** User scheduled a cancellation (access continues to period end). */
  subscription_canceled: { plan?: string };
  /** Subscription hard-revoked (access ended). */
  subscription_revoked: { plan?: string };

  // ── Onboarding ──────────────────────────────────────────────────────────────
  /** Onboarding started (server, after each successful init write). PostHog keeps one copy per user. */
  onboarding_started: NoOwnProps;
  /** Onboarding completed (server, after each successful completion write). PostHog keeps one copy per user and completed_at. */
  onboarding_completed: { creator_count: number };
  /** Onboarding step shown (client). Once per entry; `resumed` when the step came from saved progress at load. */
  onboarding_step_viewed: { step_id: OnboardingStepId; resumed?: boolean };
  /** Onboarding step finished (client). Counts are the step's selections. */
  onboarding_step_completed: { step_id: OnboardingStepId; product_count?: number; creator_count?: number };
  /** Onboarding step skipped via its Skip action, or moved past with nothing chosen (client). */
  onboarding_step_skipped: { step_id: OnboardingStepId };
  /** Back pressed on an onboarding step (client). */
  onboarding_step_back: { step_id: OnboardingStepId; to_step_id: OnboardingStepId };
  /** An onboarding request failed (client); error_code is the server's safe code. */
  onboarding_step_failed: { step_id: OnboardingStepId; error_code: string };
};

/** Every valid event name. */
export type AnalyticsEventName = keyof AnalyticsEventMap;

/** The props an event accepts: its own shape plus the common props. */
export type AnalyticsEventProps<E extends AnalyticsEventName> = AnalyticsEventMap[E] &
  Omit<AnalyticsCommonProps, keyof AnalyticsEventMap[E]>;

/**
 * Argument tuple for `track`: props are required when the event has a required own
 * prop, and optional otherwise (`logout`, `timezone_captured`).
 */
export type AnalyticsEventArgs<E extends AnalyticsEventName> =
  Partial<AnalyticsEventMap[E]> extends AnalyticsEventMap[E]
    ? [props?: AnalyticsEventProps<E>]
    : [props: AnalyticsEventProps<E>];

// ── Privacy guard ──────────────────────────────────────────────────────────────

/** Prop KEY names that must never appear (would carry PII / secrets). */
const FORBIDDEN_KEY_RE =
  /(e[\s_-]?mail|token|secret|password|passwd|authorization|cookie|credential|api[\s_-]?key|access[\s_-]?key|refresh|\bbody\b|content|message|caption|source[\s_-]?text|fullname|phone)/i;

/** A value shaped like an email address. */
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/** Strings longer than this are assumed to be freeform user content, not enums. */
const MAX_VALUE_LEN = 200;

const isProd = process.env.NODE_ENV === 'production';

/**
 * Return a human-readable violation reason for a single prop, or null if clean.
 * Exported for unit testing.
 */
export function analyticsPropViolation(key: string, value: unknown): string | null {
  if (FORBIDDEN_KEY_RE.test(key)) {
    return `key name "${key}" looks like PII or a secret`;
  }
  if (value !== null && typeof value === 'object') {
    return `value for "${key}" is non-scalar (objects/arrays are not allowed)`;
  }
  if (typeof value === 'string') {
    if (EMAIL_RE.test(value)) return `value for "${key}" looks like an email address`;
    if (value.length > MAX_VALUE_LEN) {
      return `value for "${key}" is too long (${value.length} chars; likely freeform content)`;
    }
  }
  return null;
}

/**
 * Validate + clean an event's props. Drops `undefined` keys. On a privacy
 * violation: throws in dev/test (catch misuse early), drops the prop in prod.
 */
export function sanitizeAnalyticsProps(
  props: Record<string, unknown> | undefined,
): Record<string, AllowedPropertyValue> {
  const clean: Record<string, AllowedPropertyValue> = {};
  if (!props) return clean;

  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;

    const violation = analyticsPropViolation(key, value);
    if (violation) {
      if (!isProd) {
        throw new Error(`[analytics] refusing to track: ${violation}`);
      }
      // Production: never break the user action - drop the prop and move on.
      console.warn(`[analytics] dropped prop "${key}": ${violation}`);
      continue;
    }

    clean[key] = value as AllowedPropertyValue;
  }

  return clean;
}

/**
 * The props both wrappers send: the caller's props guarded, plus the session `demo`
 * flag and `schema_version`. The single place a payload is shaped.
 */
export function finalizeAnalyticsProps(
  props: unknown,
  demo: boolean,
): Record<string, AllowedPropertyValue> {
  return {
    ...sanitizeAnalyticsProps({ ...(props as Record<string, unknown> | undefined), demo }),
    schema_version: ANALYTICS_SCHEMA_VERSION,
  };
}
