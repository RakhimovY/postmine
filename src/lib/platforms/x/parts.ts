


import twitterText from 'twitter-text';
import type { SocialAccountRow, TargetPayload, XPayloadPart, XThreadOptions } from '../types';
import { CAPS } from '../types';
import { isKlipyGifUrl } from '../../services/klipy-media';
import { composeX } from './links';

const { parseTweet } = twitterText;

/** A syntactically valid status permalink; twitter-text weighs any URL as 23. */
const PERMALINK_PLACEHOLDER = 'https://x.com/i/status/1000000000000000000';

/**
 * The posted text of every part. `firstPermalink` is known only after part 1 publishes; without
 * it the finisher is left out of the returned texts but still counted in the blockers.
 */
export function applyThreadOptions(
  texts: readonly string[],
  options: XThreadOptions | undefined,
  input: { limit: number; firstPermalink?: string },
): { texts: string[]; blockers: string[] } {
  const total = texts.length;
  const numbered = texts.map((text, i) => (options?.autoNumber && total > 1 ? `${text} ${i + 1}/${total}` : text));
  const finisher = options?.finisher === true && total > 1;
  const blockers: string[] = [];
  numbered.forEach((text, i) => {
    const measured = finisher && i === total - 1 ? `${text}\n${input.firstPermalink ?? PERMALINK_PLACEHOLDER}` : text;
    if (parseTweet(measured).weightedLength > input.limit) {
      blockers.push(`Part ${i + 1} exceeds ${input.limit} weighted characters`);
    }
  });
  if (finisher && input.firstPermalink) numbered[total - 1] = `${numbered[total - 1]}\n${input.firstPermalink}`;
  return { texts: numbered, blockers };
}

function partIssues(part: XPayloadPart, label: string): string[] {
  const issues: string[] = [];
  const photos = part.photos ?? [];
  if (part.text.trim().length === 0 && photos.length === 0 && !part.gif) issues.push(`${label} needs text, photos or a GIF`);
  if (photos.length > CAPS.x.maxImages) issues.push(`${label} has too many images: ${photos.length} (max ${CAPS.x.maxImages})`);
  if (photos.some((image) => [...image.alt].length > 1000)) issues.push(`${label} image description exceeds 1000 characters`);
  if (part.gif && photos.length > 0) issues.push(`${label} cannot combine a GIF with photos`);
  if (part.gif && !isKlipyGifUrl(part.gif.url)) issues.push(`${label} GIF source is not allowed`);
  if (part.poll) {
    if (photos.length > 0 || part.gif) issues.push(`${label} cannot combine a poll with media`);
    const { options, durationMinutes } = part.poll;
    if (options.length < 2 || options.length > 4 || options.some((o) => o.trim().length < 1 || [...o.trim()].length > 25)) {
      issues.push(`${label} poll needs 2 to 4 options of 1 to 25 characters`);
    }
    if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 10080) {
      issues.push(`${label} poll duration must be 5 to 10080 minutes`);
    }
  }
  return issues;
}

/** Every rule an xParts payload must pass before any provider call. [] = publishable. */
export function validateXParts(payload: TargetPayload, account: SocialAccountRow): string[] {
  const parts = payload.xParts ?? [];
  if (parts.length === 0) return ['Thread parts are required'];
  const issues = parts.flatMap((part, i) => partIssues(part, `Part ${i + 1}`));
  issues.push(...applyThreadOptions(parts.map((p) => p.text), payload.xThreadOptions, { limit: CAPS.x.charLimit(account) }).blockers);
  const hasPhotos = parts.some((p) => (p.photos?.length ?? 0) > 0);
  if (hasPhotos && payload.xPartsScope?.workspaceId !== account.workspace_id) issues.push('Invalid private image scope');
  return issues;
}

/** The reply slot of an xParts payload: first comment + selected link only, never part text. */
export function xPartsReplyText(payload: TargetPayload): string {
  return composeX({ firstComment: payload.firstComment, xLink: payload.xLink, preserveBodyLinks: payload.preserveBodyLinks }).replyText;
}
