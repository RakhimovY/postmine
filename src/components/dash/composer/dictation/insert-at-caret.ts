/**
 * Inserts text at the caret, replacing the selection. Pure: the caller writes `value` and moves the caret to `caret`.
 * `maxCodePoints` trims the inserted text so the whole value stays within the limit (the selection frees its room).
 */
export function insertAtCaret(value: string, selection: { start: number; end: number }, text: string, maxCodePoints?: number): { value: string; caret: number } {
  const before = value.slice(0, selection.start);
  const after = value.slice(selection.end);
  let inserted = text;
  if (maxCodePoints !== undefined) {
    const room = Math.max(0, maxCodePoints - Array.from(before).length - Array.from(after).length);
    inserted = Array.from(text).slice(0, room).join('');
  }
  return { value: before + inserted + after, caret: before.length + inserted.length };
}
