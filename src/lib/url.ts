/**
 * Small URL helpers (client-safe, no IO).
 */



export function stripWwwPrefix(hostname: string): string {
  return hostname.replace(/^www\./, '');
}

/**
 * Canonical cache key for a public website's full hostname.
 *
 * Rules:
 * - host matching is case-insensitive and the returned key is lowercase;
 * - one leading `www.` is stripped, while every other subdomain is preserved;
 * - ports, paths, query strings, fragments, and trailing slashes are ignored;
 * - bare hosts and HTTP(S) URLs are accepted;
 * - invalid hosts, IP addresses, local hosts, and single-label hosts return null.
 *
 * Keeping the full hostname isolates unrelated products hosted beneath shared PaaS
 * suffixes such as `vercel.app`, `github.io`, and `pages.dev`.
 * This is the only valid cache or snapshot key; `hostOf` is display-only.
 */
export function normalizeDomain(input: string | null | undefined): string | null {
  const value = input?.trim();
  if (!value) return null;

  try {
    const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`;
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

    const host = stripWwwPrefix(parsed.hostname.toLowerCase().replace(/\.$/, ''));
    if (
      host.length > 253 ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local')
    ) {
      return null;
    }

    const labels = host.split('.');
    if (
      labels.length < 2 ||
      labels.some(
        (label) =>
          label.length === 0 ||
          label.length > 63 ||
          !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
    ) {
      return null;
    }

    const topLevel = labels.at(-1)!;
    if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(topLevel)) return null;

    return host;
  } catch {
    return null;
  }
}

/** Normalize a human-entered public website URL while preserving its path and query. */
export function normalizePublicWebsiteUrl(input: string | null | undefined): string | null {
  const value = input?.trim();
  const domain = normalizeDomain(value);
  if (!value || !domain) return null;

  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`;
  const parsed = new URL(candidate);
  parsed.hostname = domain;
  return parsed.toString();
}



export function hostnameOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url.includes('://') ? url : `https://${url}`).hostname;
  } catch {
    return null;
  }
}



export function hostOf(url: string | null | undefined): string | null {
  const host = hostnameOf(url);
  return host === null ? null : stripWwwPrefix(host);
}
