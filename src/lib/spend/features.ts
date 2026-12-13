

export const SPEND_FEATURES = [
  'ai_detection',
  'author_memory',
  'chat',
  'dictation',
  'competitors',
  'composer_adapt',
  'composer_chat',
  'composer_rewrite',
  'context_interests',
  'doc_engine',
  'facts_extract',
  'feeds_discover',
  'feeds_reply',
  'home_niche',
  'home_prepare',
  'inbound_email',
  'onboarding_quality',
  'post_audit',
  'post_library_topup',
  'post_studio',
  'product_read',
  'project_audit',
  'project_profile',
  'tone_profile',
  'transactional_email',
] as const;

export type SpendFeature = (typeof SPEND_FEATURES)[number];

/** Who a paid call is attributed to. Both ids are server-resolved; null only where none exists. */
export interface SpendAttribution {
  feature: SpendFeature;
  userId: string | null;
  workspaceId: string | null;
}
