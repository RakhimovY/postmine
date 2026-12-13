import type { RepliesInboxResponse, ReplyMessage } from '@/lib/replies/contract';




const HOUR_MS = 60 * 60 * 1000;
/** Pages read for one window: the inbox is newest first, so a page that ends before the window ends the walk. */
export const WINDOW_PAGES = 4;

/** A mention's age on the server clock: "42 min ago", "16 h ago", "3 d ago". Null when its post time is unknown. */
export function ageOf(createdAt: string | null, nowMs: number): string | null {
  if (createdAt === null) return null;
  const minutes = Math.max(0, Math.round((nowMs - Date.parse(createdAt)) / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}

/** The start of a window of `sinceHours` before `nowMs`, or null for no window. */
export function windowStartOf(sinceHours: number | undefined, nowMs: number): number | null {
  return sinceHours === undefined ? null : nowMs - sinceHours * HOUR_MS;
}

/** A mention inside the window. A mention whose post time is unknown is not inside a window: its recency cannot be shown. */
export function inWindow(createdAt: string | null, sinceMs: number | null): boolean {
  if (sinceMs === null) return true;
  return createdAt !== null && Date.parse(createdAt) >= sinceMs;
}

/** Whether the page reaches into the window: the newest-first walk continues only while the page's oldest mention is inside it. */
export function reachesWindow(page: RepliesInboxResponse, sinceMs: number | null): boolean {
  if (sinceMs === null || page.cursor === null) return false;
  const times = page.roots.flatMap((root) => root.branches.map((branch) => branch.target.createdAt)).filter((at): at is string => at !== null);
  return times.length > 0 && Math.min(...times.map((at) => Date.parse(at))) >= sinceMs;
}

/** The page's roots with each mention's age, and only the mentions inside the window (all of them without a window). */
export function windowedRoots(page: RepliesInboxResponse, sinceMs: number | null, nowMs: number): RepliesInboxResponse['roots'] {
  return page.roots
    .map((root) => ({
      ...root,
      branches: root.branches
        .map((branch) => ({ ...branch, target: annotated(branch.target, nowMs) }))
        .filter((branch) => inWindow(branch.target.createdAt, sinceMs)),
    }))
    .filter((root) => sinceMs === null || root.branches.length > 0);
}

/** A post with its server-computed age. */
export function annotated<T extends ReplyMessage>(message: T, nowMs: number): T & { age: string | null } {
  return { ...message, age: ageOf(message.createdAt, nowMs) };
}
