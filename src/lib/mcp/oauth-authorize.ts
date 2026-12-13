import 'server-only';
import { PKCE_CODE_PATTERN, redirectUriAllowed, resourceFor } from './oauth-contract';
import { findOAuthClient, type ApprovedRequest, type OAuthClient } from './oauth-store';




const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATE_MAX = 512;

/** The request without a scope: the scope is the user's choice on the consent page, never the client's. */
export type AuthorizeRequest = Omit<ApprovedRequest, 'scope'>;

export type AuthorizeCheck =
  | { ok: true; client: OAuthClient; state: string; request: AuthorizeRequest }
  | { ok: false };

export async function checkAuthorizeRequest(params: Record<string, unknown>, origin: string): Promise<AuthorizeCheck> {
  const field = (name: string): string | undefined => (typeof params[name] === 'string' ? params[name] : undefined);
  const clientId = field('client_id') ?? '';
  const redirectUri = field('redirect_uri') ?? '';
  const challenge = field('code_challenge') ?? '';
  const state = field('state') ?? '';
  const resource = field('resource') ?? '';

  if (!UUID_PATTERN.test(clientId)) return { ok: false };
  if (field('response_type') !== 'code' || field('code_challenge_method') !== 'S256') return { ok: false };
  if (!PKCE_CODE_PATTERN.test(challenge)) return { ok: false };
  if (!state || state.length > STATE_MAX) return { ok: false };
  if (resource !== resourceFor(origin)) return { ok: false };

  const client = await findOAuthClient(clientId);
  if (!client || !redirectUriAllowed(client.redirectUris, redirectUri)) return { ok: false };
  return { ok: true, client, state, request: { clientId, redirectUri, codeChallenge: challenge, resource } };
}
