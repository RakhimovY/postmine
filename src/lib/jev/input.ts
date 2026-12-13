


/** Supplied context the caller already holds; both fields optional, null = absent. */
export interface JevSuppliedContext {
  /** Text of the parent post when this post continues a thread, if supplied. */
  parentText: string | null;
  /** Text of the quoted/referenced post, if supplied. */
  quotedText: string | null;
}

export interface JevEvaluationInput {
  /** Caller-chosen stable id of the post (opaque to Jev). */
  postId: string;
  /** Post text. May be empty (e.g. a media-only post). */
  text: string;
  /** false = the text is known-truncated/incomplete; such posts abstain. */
  textComplete: boolean;
  /** Caller-supplied language code ('en', 'ru', ...) or null when unknown. */
  language: string | null;
  /** Whether any media is attached. Presence only - never the media itself. */
  hasMedia: boolean;
  /** Supplied context, or null when the post stands alone. */
  suppliedContext: JevSuppliedContext | null;
}

export class InvalidJevInputError extends TypeError {
  constructor(detail: string) {
    super(`jev: invalid evaluation input - ${detail}`);
    this.name = 'InvalidJevInputError';
  }
}

function normalizeOptionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new InvalidJevInputError(`${field} must be a string or null`);
  return value.length > 0 ? value : null;
}

/**
 * Normalize a plain-object input at the library boundary: trims the post id,
 * lowercases the language primary subcode ('en-US' -> 'en'), coerces absent
 * context fields to null. Structural mistakes throw `InvalidJevInputError`;
 * CONTENT problems (truncation, media-only, unknown language) are not errors -
 * they are policy abstentions.
 */
export function normalizeJevInput(raw: JevEvaluationInput): JevEvaluationInput {
  if (typeof raw.postId !== 'string' || raw.postId.trim().length === 0) {
    throw new InvalidJevInputError('postId must be a non-empty string');
  }
  if (typeof raw.text !== 'string') throw new InvalidJevInputError('text must be a string');
  if (typeof raw.textComplete !== 'boolean') throw new InvalidJevInputError('textComplete must be a boolean');
  if (typeof raw.hasMedia !== 'boolean') throw new InvalidJevInputError('hasMedia must be a boolean');
  if (raw.language !== null && raw.language !== undefined && typeof raw.language !== 'string') {
    throw new InvalidJevInputError('language must be a string or null');
  }

  const language =
    raw.language === null || raw.language === undefined
      ? null
      : raw.language.trim().split('-')[0].toLowerCase() || null;

  const suppliedContext = raw.suppliedContext
    ? {
        parentText: normalizeOptionalText(raw.suppliedContext.parentText, 'suppliedContext.parentText'),
        quotedText: normalizeOptionalText(raw.suppliedContext.quotedText, 'suppliedContext.quotedText'),
      }
    : null;

  return {
    postId: raw.postId.trim(),
    text: raw.text,
    textComplete: raw.textComplete,
    language,
    hasMedia: raw.hasMedia,
    suppliedContext,
  };
}
