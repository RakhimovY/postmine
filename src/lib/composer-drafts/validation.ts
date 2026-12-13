


import { weightedLength } from '@/lib/platforms/weighted';
import { applyThreadOptions } from '@/lib/platforms/x/parts';
import { isKlipyMediaUrl } from '@/lib/klipy-hosts';
import {
  COMPOSER_PHOTO_LIMIT,
  COMPOSER_POLL_MINUTES,
  COMPOSER_POLL_OPTION_CHARS,
  COMPOSER_POLL_OPTIONS,
  type ComposerErrorCode,
  type ComposerPart,
  type ComposerThreadOptions,
} from './contract';

export type PartViolation = { code: ComposerErrorCode; partId: string | null };

/** `>1 gif` cannot pass the part schema, so it is named before the schema runs. */
export function multipleGifViolation(raw: unknown): PartViolation | null {
  if (!raw || typeof raw !== 'object' || !('parts' in raw) || !Array.isArray(raw.parts)) return null;
  for (const part of raw.parts as unknown[]) {
    if (part && typeof part === 'object' && 'gif' in part && Array.isArray(part.gif)) {
      const id = 'id' in part ? part.id : null;
      return { code: 'too_many_gifs', partId: typeof id === 'string' ? id : null };
    }
  }
  return null;
}

/** The first structural violation of the parts, or null. Poll options are compared trimmed. */
export function validateParts(parts: readonly ComposerPart[]): PartViolation | null {
  const partIds = new Set<string>();
  const assetIds = new Set<string>();
  for (const part of parts) {
    const at = (code: ComposerErrorCode): PartViolation => ({ code, partId: part.id });
    if (partIds.has(part.id)) return at('duplicate_part_id');
    partIds.add(part.id);
    if (part.photos.length > 0 && part.gif) return at('photos_with_gif');
    if (part.photos.length > 0 && part.poll) return at('photos_with_poll');
    if (part.gif && part.poll) return at('gif_with_poll');
    if (part.photos.length > COMPOSER_PHOTO_LIMIT) return at('too_many_photos');
    for (const photo of part.photos) {
      if (assetIds.has(photo.assetId)) return at('duplicate_photo');
      assetIds.add(photo.assetId);
    }
    if (part.gif && !(isKlipyMediaUrl(part.gif.url) && isKlipyMediaUrl(part.gif.previewUrl))) return at('gif_host');
    if (part.poll) {
      const { options, durationMinutes } = part.poll;
      if (options.length < COMPOSER_POLL_OPTIONS.min || options.length > COMPOSER_POLL_OPTIONS.max) {
        return at('poll_options_count');
      }
      if (options.some((option) => {
        const length = [...option.trim()].length;
        return length < COMPOSER_POLL_OPTION_CHARS.min || length > COMPOSER_POLL_OPTION_CHARS.max;
      })) return at('poll_option_length');
      if (durationMinutes < COMPOSER_POLL_MINUTES.min || durationMinutes > COMPOSER_POLL_MINUTES.max) {
        return at('poll_duration');
      }
    }
  }
  return null;
}

/** The stored form of a valid part: poll options trimmed, nothing else rewritten. */
export function normalizePart(part: ComposerPart): ComposerPart {
  return part.poll
    ? { ...part, poll: { ...part.poll, options: part.poll.options.map((option) => option.trim()) } }
    : part;
}

/**
 * Any status URL weighs 23 in X's weighted length, so this stands in for part 1's permalink,
 * which exists only once part 1 is posted.
 */
const FINISHER_PERMALINK = 'https://x.com/i/status/1000000000000000000';

/** The texts X will receive: numbering and the finisher applied exactly as the adapter does. */
export function postedTexts(texts: readonly string[], options: ComposerThreadOptions): string[] {
  return applyThreadOptions(texts, options, { limit: Number.MAX_SAFE_INTEGER, firstPermalink: FINISHER_PERMALINK }).texts;
}

/**
 * The send gate. `part_incomplete` = no text and no photo or GIF (a poll needs its question);
 * `part_too_long` = the posted text's X weighted length over the connected account's limit.
 */
export function partBlockers(parts: readonly ComposerPart[], options: ComposerThreadOptions, charLimit: number): string[] {
  const posted = postedTexts(parts.map((part) => part.text), options);
  const blockers: string[] = [];
  parts.forEach((part, index) => {
    if (part.text.trim() === '' && part.photos.length === 0 && !part.gif) blockers.push(`part_incomplete:${part.id}`);
    if (weightedLength('x', posted[index]) > charLimit) blockers.push(`part_too_long:${part.id}`);
  });
  return blockers;
}
