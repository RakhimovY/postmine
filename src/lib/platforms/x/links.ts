


import twitterText from 'twitter-text';
const { extractUrls, extractUrlsWithIndices } = twitterText;

/** The payload fields this module reads. Structurally satisfied by TargetPayload. */
export interface XComposePayload {
  segments?: string[];
  text?: string;
  /** The shared first-comment (options_json.firstComment), applies to every platform. */
  firstComment?: string;
   
  xLink?: string;
  /** Exact-consent composer payloads keep body URLs in place instead of applying the legacy guard. */
  preserveBodyLinks?: boolean;
}

/** The composed X publish plan: reviewed body units plus the optional single first reply. */
export interface XComposition {
  /** Ordered, non-empty body units to post. Legacy/adapt payloads remain URL-free. */
  bodyUnits: string[];
  /** Links routed to the reply, deduped in order. */
  links: string[];
  /** The SINGLE first-reply text (option (a): shared comment + links, deduped). '' = no reply step. */
  replyText: string;
}

/**
 * All URLs in `text`, in order of appearance, via twitter-text. Includes bare
 * domains ("example.org") and t.co short links, exactly as X auto-links them, so a
 * link the user pasted without a protocol is still routed. NOT deduped (callers that
 * need uniqueness use the deduped paths below); raw occurrence order is preserved.
 */
export function detectUrls(text: string): string[] {
  if (!text) return [];
  return extractUrls(text) ?? [];
}

/** Dedupe a list of URLs, preserving first-seen order; drops blanks. */
function dedupeInOrder(urls: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of urls) {
    const k = u.trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

/** Collapse the whitespace a stripped-out URL leaves behind, without flattening paragraphs. */
function tidyBody(s: string): string {
  return s
    .replace(/[ \t]+/g, ' ') // collapse runs of spaces/tabs left by a removed URL
    .replace(/ *\n */g, '\n') // trim spaces hugging a newline
    .replace(/\n{3,}/g, '\n\n') // a removed URL-only line collapses to one blank line, not many
    .trim();
}

/**
 * Split a text into a URL-free body + the URLs it contained (deduped, in order).
 * The § 8 server-guard / adapt post-process primitive. URLs are removed by their
 * matched span (twitter-text indices), not by substring replace, so a bare domain
 * that is a substring of a longer word is never over-stripped.
 */
export function extractBodyLinks(text: string): { body: string; links: string[] } {
  const matches = extractUrlsWithIndices(text) ?? [];
  if (matches.length === 0) return { body: text, links: [] };
  // Strip spans right-to-left so earlier indices stay valid as we slice.
  let body = text;
  for (let i = matches.length - 1; i >= 0; i--) {
    const [start, end] = matches[i].indices;
    body = body.slice(0, start) + ' ' + body.slice(end);
  }
  return { body: tidyBody(body), links: dedupeInOrder(matches.map((m) => m.url)) };
}

/**
 * Option (a): the SINGLE X first-reply text = the shared first comment with the
 * X-link(s) appended on a new line, DEDUPED — a link already present in the comment
 * is not re-appended (spec § 4 / § 7). Returns '' when there is nothing to post.
 */
export function composeXReply(firstComment: string, links: string[]): string {
  const comment = (firstComment ?? '').trim();
  const alreadyInComment = new Set(detectUrls(comment).map((u) => u.trim()));
  const toAppend = dedupeInOrder(links).filter((l) => !alreadyInComment.has(l.trim()));
  if (comment.length === 0) return toAppend.join(' ');
  if (toAppend.length === 0) return comment;
  return `${comment}\n\n${toAppend.join(' ')}`;
}



export function composeX(payload: XComposePayload): XComposition {
  const segments = (payload.segments ?? []).filter((s) => s.trim().length > 0);
  const rawUnits = segments.length > 0 ? segments : [payload.text ?? ''];

  const bodyUnits: string[] = [];
  const residualLinks: string[] = [];
  const preserveBodyLinks = payload.preserveBodyLinks === true;
  for (const unit of rawUnits) {
    if (preserveBodyLinks) {
      if (unit.trim().length > 0) bodyUnits.push(unit);
      continue;
    }
    const { body, links } = extractBodyLinks(unit);
    // Drop a unit that was ONLY a link (bare-link edge, § 7): an empty tweet cannot post.
    if (body.trim().length > 0) bodyUnits.push(body);
    residualLinks.push(...links);
  }

  const links = dedupeInOrder([
    ...detectUrls(payload.xLink ?? ''),
    ...(preserveBodyLinks ? [] : residualLinks),
  ]);
  const replyText = composeXReply(payload.firstComment ?? '', links);
  return { bodyUnits, links, replyText };
}

/**
 * Adapt-time X link routing (spec § 5 Path 1): given the model's `segments` and its
 * separately-emitted `link`, return URL-free segments + the combined link string —
 * the model's link first, then any URL that leaked into a segment, deduped, in order.
 *
 * ALWAYS returns a `link` string (possibly ''): an empty result CLEARS a stale prior
 * xLink when a re-adapt's source no longer has a URL (so the round stays authoritative
 * over the link, exactly as it is over the segments). A segment that was ONLY a URL is
 * dropped (the bare-link edge, § 7 — the body hook is the model's job).
 */


/** The ordered, non-empty X body units; legacy/adapt payloads are URL-free. */


/** The X first-reply text for a payload (option (a), deduped). '' when no reply step. */


/** Whether the X publish plan includes a trailing first-reply step. */
export function xExpectsReply(payload: XComposePayload): boolean {
  return composeX(payload).replyText.length > 0;
}
