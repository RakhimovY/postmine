/** The anchor id of an article H2. Shared by the MDX heading and the table of contents. */
export function headingId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * A heading text with an optional explicit id: "Title [#slug]" is labelled "Title" with id "slug" (feature sections
 * merged into a parent page). Any other heading takes headingId(text).
 */
export function splitHeading(text: string): { label: string; id: string; explicit: boolean } {
  const match = text.match(/^(.*?)\s*\[#([a-z0-9-]+)\]\s*$/);
  if (match) return { label: match[1], id: match[2], explicit: true };
  return { label: text, id: headingId(text), explicit: false };
}
