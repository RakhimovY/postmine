/** Names of an updates page (the last path segment), best first. */
const UPDATES_NAMES = ['changelog', 'updates', 'releases', 'whats-new', 'news', 'blog'];

/** The site's updates page among the links of one of its pages: its host or a subdomain of it (www aside), best name, then shortest address. A subdomain's first label is the name when the path has none. */
export function pickUpdatesPage(siteUrl: string, links: string[]): string | null {
  const host = (url: URL) => url.hostname.replace(/^www\./, '');
  const site = new URL(siteUrl);
  const siteHost = host(site);
  const nameRank = (name: string) => UPDATES_NAMES.indexOf(name.toLowerCase());
  const found: { rank: number; url: string }[] = [];
  for (const link of links) {
    if (!URL.canParse(link, site)) continue;
    const url = new URL(link, site);
    const path = url.pathname.replace(/\/+$/, '');
    const linkHost = host(url);
    const subdomain = linkHost.endsWith(`.${siteHost}`);
    if (linkHost !== siteHost && !subdomain) continue;
    let rank = nameRank(path.slice(path.lastIndexOf('/') + 1));
    if (rank < 0 && subdomain) rank = nameRank(linkHost.split('.')[0]);
    if (rank >= 0) found.push({ rank, url: `${url.origin}${path}` });
  }
  found.sort((a, b) => a.rank - b.rank || a.url.length - b.url.length);
  return found[0]?.url ?? null;
}
