/** Pure game rank and keyboard helpers retained for the unrelated 404 Runner. */


// ─── Ranks (game-over card + share text) ──────────────────────────────────────

/** i18n key suffixes under landing.runner.ranks, best rank first. */
export const RUNNER_RANKS = [
  { min: 500, key: 'attentionBaron' },
  { min: 250, key: 'shadowbanSurvivor' },
  { min: 100, key: 'replyMiner' },
  { min: 0, key: 'cricketWhisperer' },
] as const;

export type RunnerRankKey = (typeof RUNNER_RANKS)[number]['key'];

/** Rank for a finished run. */
export function rankKeyForScore(score: number): RunnerRankKey {
  const s = Number.isFinite(score) ? score : 0;
  return (RUNNER_RANKS.find((r) => s >= r.min) ?? RUNNER_RANKS[RUNNER_RANKS.length - 1]).key;
}

// ─── Keyboard capture guard ───────────────────────────────────────────────────

/**
 * True when a key event targets an interactive element (button, link, form
 * control, editable region). The game's window-level Space capture (jump /
 * restart) must NEVER swallow native activation of mute, links or inputs.
 * Shared by the engine and the game-over restart handler.
 */
export function isInteractiveEventTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  return Boolean(
    target.isContentEditable || target.closest('button, a, input, textarea, select'),
  );
}

// ─── Challenge (?score=N landing param + X web-intent) ────────────────────────

const CHALLENGE_PARAM = 'score';


/**
 * The landing URL a challenged visitor opens: current locale page + ?score=N + UTM.
 * `pathname` is the locale-prefixed landing path (e.g. /en), `origin` the site origin.
 */
export function challengeShareUrl(origin: string, pathname: string, score: number): string {
  const url = new URL(pathname, origin);
  url.searchParams.set(CHALLENGE_PARAM, String(Math.max(0, Math.floor(score))));
  url.searchParams.set('utm_source', 'x');
  url.searchParams.set('utm_medium', 'social');
  url.searchParams.set('utm_campaign', 'runner_challenge');
  return url.toString();
}

