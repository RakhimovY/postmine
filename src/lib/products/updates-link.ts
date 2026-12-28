/** Names of an updates page (the last path segment), best first. */
const UPDATES_NAMES = ['changelog', 'updates', 'releases', 'whats-new', 'news', 'blog'];

/** The site's updates page among the links of one of its pages: same host (www aside), best name, then shortest path. */
export function pickUpdatesPage(siteUrl: string, links: string[]): string | null {
  const host = (url: URL) => url.hostname.replace(/^www\./, '');
  const site = new URL(siteUrl);
  const found: { rank: number; url: string }[] = [];
  for (const link of links) {
    if (!URL.canParse(link, site)) continue;
    const url = new URL(link, site);
    const path = url.pathname.replace(/\/+$/, '');
    const rank = UPDATES_NAMES.indexOf(path.slice(path.lastIndexOf('/') + 1).toLowerCase());
    if (rank >= 0 && host(url) === host(site)) found.push({ rank, url: `${url.origin}${path}` });
  }
  found.sort((a, b) => a.rank - b.rank || a.url.length - b.url.length);
  return found[0]?.url ?? null;
}
