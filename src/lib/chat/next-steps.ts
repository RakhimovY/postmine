import messages from '@/messages/en.json';

/** The chips' wording (chatPanel.chips in the catalog). The product UI is English only, so every turn gets these English chips. */
const CHIPS = (messages as { chatPanel: { chips: Record<string, string> } }).chatPanel.chips;

/** A next step: a text the user can send, or a chip that runs a preview's confirm (no model call). */
export type NextStep = string | { label: string; confirm: { tool: 'schedule_confirm'; token: string } };

const SCHEDULE_ALL = (messages as { chatPanel: { scheduleAll: string } }).chatPanel.scheduleAll;

/** The schedule preview's Confirm as a chip above the input: "Schedule all N" runs the preview's own confirm. */
export function scheduleChipOf(result: { items?: unknown; token?: unknown }): NextStep | null {
  if (!Array.isArray(result.items) || typeof result.token !== 'string') return null;
  const placed = result.items.filter((row) => (row as { ok?: unknown }).ok !== false).length;
  return { label: SCHEDULE_ALL.replace('{count}', String(placed)), confirm: { tool: 'schedule_confirm', token: result.token } };
}

/** The next steps by the tool a turn ran (its last card, else its last tool with a rule). Keys of chatPanel.chips. */
const STEPS_BY_TOOL: Record<string, string[]> = {
  queue_get: ['fillSlots', 'planWeek'],
  queue_slots_preview: ['showQueue', 'writeMore'],
  schedule_preview: ['showQueue', 'writeMore'],
  posts_list: ['scheduleNext', 'fillSlots'],
  studio_posts_create: ['scheduleThem', 'makeShorter'],
  draft_create: ['scheduleIt', 'makeShorter'],
  post_remix: ['remixAgain', 'editDraft'],
  thread_create: ['scheduleThread', 'strongerHook'],
  analytics_posts: ['remixBest', 'showFlopped'],
  analytics_overview: ['remixBest', 'showFlopped'],
  mentions_unreplied: ['draftReplies', 'showTargets'],
  reply_targets_find: ['showMore', 'shorterReplies'],
  context_get: ['fixStyle', 'writeFromContext'],
  context_preview: ['showContext', 'writePostsFromIt'],
  author_analysis: ['createWriter', 'findBangers'],
  credits_get: ['checkLimits', 'writeThree'],
};
const DEFAULT_STEPS = ['showQueue', 'writeThree'];

/** The chips of an answer that wrote none: its last card's rule, else the last tool with a rule, else the default pair. */
export function nextStepsFor(lastCardTool: string | null, usedTools: string[]): string[] {
  const lastUsed = [...usedTools].reverse().find((name) => STEPS_BY_TOOL[name]);
  const keys = STEPS_BY_TOOL[lastCardTool ?? ''] ?? (lastUsed ? STEPS_BY_TOOL[lastUsed] : undefined) ?? DEFAULT_STEPS;
  return keys.map((key) => CHIPS[key] ?? key);
}
