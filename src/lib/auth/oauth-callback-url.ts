export function oauthCallbackUrl(
  origin: string,
  next: string,
  provider: 'x',
  options?: { linkIdentity?: boolean },
): string {
  const params = new URLSearchParams({ next, provider });
  if (options?.linkIdentity) params.set('link_provider', provider);
  return `${origin}/api/auth/callback?${params.toString()}`;
}
