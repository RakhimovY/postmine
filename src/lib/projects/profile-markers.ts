


export function textMarkerEarned(current: unknown, next: string): boolean {
  const stored = typeof current === 'string' ? current : '';
  return next !== stored && (next.trim() !== '' || stored.trim() !== '');
}

/** Same rule for pain terms: an all-removed list is a founder decision; an untouched empty list is not. */


