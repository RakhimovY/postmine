


import type { RewriteAction } from '@/lib/composer-rewrite/prompts';

export type RewriteCommand = { action: RewriteAction } | { instruction: string };

export type RewriteOverlay = {
  partId: string;
  liveText: string;
  candidate: string | null;
  generation: number;
  /** The untouched text around a selection rewrite; null rewrites the whole part. */
  around: { prefix: string; suffix: string } | null;
  status: 'prompt' | 'running' | 'diff';
};

export type RewriteRequestBody =
  | { text: string; selection?: { start: number; end: number }; action: RewriteAction }
  | { text: string; selection?: { start: number; end: number }; instruction: string };

/** The ten presets as the menu and the chips group them. */
export const REWRITE_GROUPS: readonly { heading: 'rephrase' | 'makeItMore' | null; actions: readonly RewriteAction[] }[] = [
  { heading: null, actions: ['improve_grammar', 'translate_en'] },
  { heading: 'rephrase', actions: ['hook', 'more_details'] },
  { heading: 'makeItMore', actions: ['engaging', 'humorous', 'creative', 'sarcastic', 'inspirational', 'concise'] },
];

/** A new overlay (prompt, nothing run yet) over the part's live text; a non-empty `[start, end)` makes it a selection rewrite. */
export function openOverlay(partId: string, liveText: string, selection: { start: number; end: number } | null): RewriteOverlay {
  const around = selection && selection.start < selection.end
    ? { prefix: liveText.slice(0, selection.start), suffix: liveText.slice(selection.end) }
    : null;
  return { partId, liveText, candidate: null, generation: 0, around, status: 'prompt' };
}

/** The request of the next run: over the candidate once there is one, else over the live text. */
export function rewriteRequest(overlay: RewriteOverlay, command: RewriteCommand): RewriteRequestBody {
  const text = overlay.candidate ?? overlay.liveText;
  const selection = overlay.around
    ? { start: overlay.around.prefix.length, end: text.length - overlay.around.suffix.length }
    : undefined;
  return { text, ...(selection ? { selection } : {}), ...command };
}

/** The result as the new candidate, or null when it touched the original text outside the selection. */
export function acceptedResult(overlay: RewriteOverlay, result: string): string | null {
  if (!overlay.around) return result;
  const { prefix, suffix } = overlay.around;
  if (result.length < prefix.length + suffix.length) return null;
  return result.startsWith(prefix) && result.endsWith(suffix) ? result : null;
}
