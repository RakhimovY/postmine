


export const LOG_PREFIXES = [
  // Pre-existing logger domains (grep of logEvent/logWarn/logError call sites).
  'ai-credits',
  'audit',
  'author-memory',
  'auth/callback',
  'batch-schedule',
  'billing-checkout',
  'billing-sync',
  'chat',
  'chat-billing',
  'competitors',
  'composer',
  'composer-chat',
  'connections/x',
  'credits-missions',
  'cron-publish',
  'engage-consent',
  'dashboard',
  'facts',
  'feeds-reply-settings',
  'inbound/resend',
  'ladder',
  'link-preview',
  'link-preview-image',
  'manual-save',
  'mcp',
  'my-replies',
  'oauth',
  'onboarding',
  'onboarding-voice',
  'pagespeed',
  'parse',
  'post-audit',
  'posts',
  'profile-extract',
  'publication',
  'publish',
  'queue-activity',
  'replies',
  'replies-eligibility',
  'replies-skips',
  'schedule',
  'spend',
  'style-guide',
  'tone-profile',
  'x-analytics',
  'x-api',
  'x-capability',
  'x-circle-share',
  'x-gateway',
  'x-oppty',
  'x-post-generate',
  'x-token',
  'context',
  'context-creators',
  'credits',
  'credits-notices',
  'jev',
   
  'auth-callback',
  'client',
  'connections',
  'documents',
  'documents-readiness',
  'home',
  'oauth-x-callback',
  'polar-webhook',
  'post-audit-events',
  'post-audits',
  'workspace-context',
] as const;

export type LogPrefix = (typeof LOG_PREFIXES)[number];

const REGISTERED: Record<string, true> = Object.fromEntries(LOG_PREFIXES.map((prefix) => [prefix, true]));

/** True only for a prefix that is listed above. Anything else is never sent to PostHog. */
export function isRegisteredLogPrefix(value: unknown): value is LogPrefix {
  return typeof value === 'string' && Object.hasOwn(REGISTERED, value);
}
