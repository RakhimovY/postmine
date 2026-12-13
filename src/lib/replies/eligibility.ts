


import type { SendEligibility } from './contract';

/** The persisted evidence surface of the target post (a subset of store.PostRow). */
export interface SendEligibilityInput {
  availability: 'available' | 'unavailable' | 'deleted' | 'protected';
  replySettings: string | null;
  mentionUserIds: readonly string[];
  

  quotedPostAuthorId: string | null;
}

export interface SendEligibilityContext {
  /** Server-verified connected X account id (never a client-supplied value). */
  connectedXUserId: string;
}

export function classifySendEligibility(
  post: SendEligibilityInput,
  ctx: SendEligibilityContext,
  confirmedOutcome: boolean,
): SendEligibility {
  if (post.availability !== 'available') return 'unavailable';
  if (confirmedOutcome) return 'allowed';
   
  // self-serve reply signal - it holds under ANY reply_settings value. An EMPTY mention
  // list is absent evidence (no entities in the payload), never a determined non-summon.
  if (post.mentionUserIds.includes(ctx.connectedXUserId)) return 'allowed';
   
  // the author pulled our exact content into their post. Evidence is RESOLVED AUTHORSHIP of
  // the quoted post from stored rows; a foreign author (the mutation invariant: someone
  // else's post quoted) or an unknown/unstored one never widens permission.
  if (post.quotedPostAuthorId !== null && post.quotedPostAuthorId === ctx.connectedXUserId) return 'allowed';
  // reply_settings spelling: the current documented wire value is snake_case
  // ('mentioned_users'); the historical camelCase variant ('mentionedUsers') carries the
  // identical rule. Both are recognized by a case/underscore-insensitive comparison - no
  // other value is reinterpreted, so an unknown provider value can never widen permission.
  const rule = post.replySettings?.replace(/_/g, '').toLowerCase() ?? null;
  if (rule === 'mentionedusers') {
    // An EMPTY mention list is absent evidence (no entities in the payload), never a
     
    // others only proves the account is excluded.
    if (post.mentionUserIds.length === 0) return 'unverified';
    return 'blocked';
  }
  return 'unverified';
}
