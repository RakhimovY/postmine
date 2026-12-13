import 'server-only';
import { normalizeUrl, type Competitor } from '@/lib/services/competitors';
import { stripWwwPrefix } from '@/lib/url';

type ClientRow = { name: string; url: string };

function competitorMatchKey(raw: string): string {
  const normalized = normalizeUrl(raw);
  try {
    const url = new URL(normalized);
    url.hostname = stripWwwPrefix(url.hostname);
    return normalizeUrl(url.toString());
  } catch {
    return normalized;
  }
}



export function mergeCompetitors(
  existing: Competitor[],
  client: ClientRow[],
  cap: number | null,
): { merged: Competitor[]; changed: boolean } {
  const sorted = [...existing].sort((a, b) => a.rank - b.rank);
  const visibleCount = cap === null ? sorted.length : cap;
  const preserved = sorted.slice(visibleCount);

  // Discovery metadata is preserved for any url that already existed (matched anywhere in the set).
  const reasonByUrl = new Map(sorted.map((r) => [competitorMatchKey(r.url), r.reason]));
  const relationshipByUrl = new Map(sorted.map((r) => [competitorMatchKey(r.url), r.relationship ?? null]));
  const existingByUrl = new Map(sorted.map((r) => [competitorMatchKey(r.url), r]));

  // Reconcile the visible window against the client list (client order wins), de-duping the
  // client's own non-empty urls so a repeated url does not create two rows.
  const seen = new Set<string>();
  const reconciled: Competitor[] = [];
  for (const c of client) {
    const key = competitorMatchKey(c.url);
    if (c.url !== '' && seen.has(key)) continue;
    if (c.url !== '') seen.add(key);
    reconciled.push({
      url: existingByUrl.get(key)?.url ?? c.url,
      name: c.name,
      reason: reasonByUrl.get(key) ?? '',
      relationship: relationshipByUrl.get(key) ?? null,
      rank: 0,
    });
  }

  // Keep preserved rows the client did not re-list (avoids a duplicate if a beyond-cap url
  // somehow reappears in the client payload).
  const clientUrls = new Set(client.filter((c) => c.url !== '').map((c) => competitorMatchKey(c.url)));
  const preservedFinal = preserved.filter((r) => !clientUrls.has(competitorMatchKey(r.url)));

  const merged = [...reconciled, ...preservedFinal].map((r, i) => ({ ...r, rank: i + 1 }));

  const sig = (rows: Array<{ url: string; name: string }>) =>
    JSON.stringify(rows.map((r) => [competitorMatchKey(r.url), r.name]).sort());
  const changed = sig(sorted) !== sig(merged);

  return { merged, changed };
}
