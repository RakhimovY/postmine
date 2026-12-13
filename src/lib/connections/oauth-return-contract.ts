/** Shared, dependency-light literals for the dashboard OAuth return boundary. */
export const POSTS_WORKSPACE_VIEWS = ['posts', 'calendar', 'chat'] as const;
export type PostsWorkspaceView = (typeof POSTS_WORKSPACE_VIEWS)[number];

export const OAUTH_RETURN_TRIGGERS = ['x_publication'] as const;
export type OAuthReturnTrigger = (typeof OAUTH_RETURN_TRIGGERS)[number];

export const OAUTH_RETURN_QUERY_KEYS = {
  trigger: 'oauth_trigger',
  nonce: 'oauth_nonce',
} as const;

export const OAUTH_CONNECTED_MARKERS = ['x', 'x_link', 'linkedin', 'threads'] as const;
export const OAUTH_ERROR_MARKERS = ['auth', 'state', 'x_oauth', 'already_connected', 'x_identity_collision', 'email_exists', 'provider_refused'] as const;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isOAuthReturnTrigger(value: unknown): value is OAuthReturnTrigger {
  return typeof value === 'string' && OAUTH_RETURN_TRIGGERS.includes(value as OAuthReturnTrigger);
}
