


import { applyThreadOptions } from '@/lib/platforms/x/parts';
import { weightedLength } from '@/lib/platforms/weighted';
import type { ComposerEntry, ComposerPart, ComposerPoll, ComposerThreadOptions } from './composer-client';

/** X's standard per-post weighted limit; the ring, the fold guide and the submit gate share it. */
export const X_POST_LIMIT = 280;
export const POLL_CHOICE_LIMIT = 25;
export const POLL_MAX_CHOICES = 4;
export const POLL_MIN_MINUTES = 5;
export const POLL_MAX_MINUTES = 10_080;

export type ComposerDraft = {
  entryId: string | null;
  revision: number;
  status: ComposerEntry['status'];
  scheduledAt: string | null;
  permalink: string | null;
  /** Durable publication failure for recovery; presented once by toast, never as inline copy. */
  error: string | null;
  title: string;
  scratchpad: string;
  parts: ComposerPart[];
  threadOptions: ComposerThreadOptions;
};

/** Session-zone projection only: retain the card and server-slot 12-hour presentation shapes. */
export function formatComposerScheduledAt(instantUtc: string, timeZone: string, locale: string, shape: 'card' | 'slot'): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat(locale, {
    timeZone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
    weekday: shape === 'slot' ? 'short' : undefined,
  }).formatToParts(new Date(instantUtc)).map((part) => [part.type, part.value]));
  const time = `${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
  return shape === 'card'
    ? `${parts.month}, ${parts.day} ${time}`
    : `${time} - ${parts.month} ${parts.day} (${parts.weekday})`;
}

/**
 * A failed (partial/unknown) publication may already be on X, so its content is frozen: the only
 * ways forward are Retry publish, Reuse as new draft and Delete - never a PATCH.
 */
export const draftIsReadOnly = (draft: Pick<ComposerDraft, 'status'>) => draft.status === 'failed';

export function newPart(text = ''): ComposerPart {
  return {
    id: crypto.randomUUID(),
    text,
    photos: [],
    gif: null,
    poll: null,
    disclosures: { paidPartnership: false, madeWithAi: false },
  };
}

export function emptyDraft(parts: ComposerPart[] = [newPart()]): ComposerDraft {
  return {
    entryId: null,
    revision: 0,
    status: 'draft',
    scheduledAt: null,
    permalink: null,
    error: null,
    title: '',
    scratchpad: '',
    parts,
    threadOptions: { autoNumber: false, finisher: false },
  };
}

export function draftFromEntry(entry: ComposerEntry): ComposerDraft {
  return {
    entryId: entry.id,
    revision: entry.revision,
    status: entry.status,
    scheduledAt: entry.scheduledAt,
    permalink: entry.permalink,
    error: entry.error,
    title: entry.title,
    scratchpad: entry.scratchpad,
    parts: entry.parts.length > 0 ? entry.parts : [newPart()],
    threadOptions: entry.threadOptions,
  };
}

/** The editable fields one PATCH writes. */
export type EntryFields = Pick<ComposerDraft, 'parts' | 'title' | 'scratchpad' | 'threadOptions'>;

export const entryFieldsOf = (source: EntryFields): EntryFields => ({
  parts: source.parts, title: source.title, scratchpad: source.scratchpad, threadOptions: source.threadOptions,
});

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const PART_FIELDS = ['text', 'photos', 'gif', 'poll', 'disclosures'] as const;



export function rebaseLocalEdit(base: EntryFields, local: EntryFields, server: EntryFields): EntryFields | null {
  const ids = (fields: EntryFields) => fields.parts.map((part) => part.id);
  if (!sameValue(ids(server), ids(base))) return null;
  let conflict = false;
  const pick = <T,>(mine: T, was: T, theirs: T): T => {
    if (sameValue(mine, was)) return theirs;
    if (!sameValue(theirs, was) && !sameValue(theirs, mine)) conflict = true;
    return mine;
  };
  const baseParts = new Map(base.parts.map((part) => [part.id, part]));
  const serverParts = new Map(server.parts.map((part) => [part.id, part]));
  // The server kept the base structure, so the local structure (added/removed/moved parts) stands.
  const parts = local.parts.map((mine) => {
    const theirs = serverParts.get(mine.id);
    const was = baseParts.get(mine.id);
    if (!theirs || !was) return mine;
    const merged = { ...theirs, id: mine.id };
    for (const key of PART_FIELDS) Object.assign(merged, { [key]: pick(mine[key], was[key], theirs[key]) });
    return merged;
  });
  const merged = {
    parts,
    title: pick(local.title, base.title, server.title),
    scratchpad: pick(local.scratchpad, base.scratchpad, server.scratchpad),
    threadOptions: pick(local.threadOptions, base.threadOptions, server.threadOptions),
  };
  // A part removed here that the server changed is a conflict too: removing it would drop their edit.
  const localIds = new Set(ids(local));
  if (base.parts.some((was) => !localIds.has(was.id) && !sameValue(serverParts.get(was.id), was))) conflict = true;
  return conflict ? null : merged;
}

export const partWeightedLength = (part: ComposerPart) => weightedLength('x', part.text);

export const partHasMedia = (part: ComposerPart) => part.photos.length > 0 || part.gif !== null;

export function pollIsValid(poll: ComposerPoll | null): boolean {
  if (!poll) return true;
  return poll.options.length >= 2 && poll.options.length <= POLL_MAX_CHOICES
    && poll.options.every((option) => option.trim().length >= 1 && [...option.trim()].length <= POLL_CHOICE_LIMIT)
    && Number.isInteger(poll.durationMinutes)
    && poll.durationMinutes >= POLL_MIN_MINUTES && poll.durationMinutes <= POLL_MAX_MINUTES;
}

export const partIsEmpty = (part: ComposerPart) => part.text.trim() === '' && !partHasMedia(part);

/**
 * The red "Incomplete" marker: an empty part inside a thread (a lone empty editor is simply not
 * ready yet) or a poll X would refuse. Every such part shows it at once.
 */
export const partIsIncomplete = (part: ComposerPart, partCount: number) =>
  (partCount > 1 && partIsEmpty(part)) || !pollIsValid(part.poll);



export function overLimitParts(parts: readonly ComposerPart[], options: ComposerThreadOptions, limit: number = X_POST_LIMIT): ReadonlySet<number> {
  const { blockers } = applyThreadOptions(parts.map((part) => part.text), options, { limit });
  const over = new Set<number>();
  parts.forEach((_, index) => {
    if (blockers.includes(`Part ${index + 1} exceeds ${limit} weighted characters`)) over.add(index);
  });
  return over;
}

/** Schedule, its arrow and Publish all require every part to be publishable as posted. */
export function draftCanSubmit(parts: readonly ComposerPart[], options: ComposerThreadOptions, limit: number = X_POST_LIMIT): boolean {
  return parts.length > 0
    && parts.every((part) => !partIsEmpty(part) && pollIsValid(part.poll))
    && overLimitParts(parts, options, limit).size === 0;
}

/** Whether the draft holds anything worth persisting (the first non-empty edit creates it). */
export const draftHasContent = (draft: ComposerDraft) =>
  draft.parts.some((part) => part.text.trim() !== '' || partHasMedia(part) || part.poll !== null)
  || draft.title.trim() !== '' || draft.scratchpad.trim() !== '';
