 
import type { StudioRun } from '@/lib/post-studio/contract';

/** A stored "done" ends processing, even when the run stopped before reaching its target. */
export function runStatus(run: StudioRun) {
  if (run.status !== 'done') return run.status;
  if (run.postsDone === 0) return 'empty';
  return run.postsDone < run.postsTarget ? 'partial' : 'done';
}

/** A failed run request; `code` is the server's error, `runId` the running run on a 409. */
export class RunRequestError extends Error {
  constructor(readonly code: string, readonly runId: string | null) { super(code); }
}

/** The browser's zone: the hint the server resolves the Post Studio day from. */
function browserZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

async function read<T>(response: Response): Promise<T> {
  if (response.ok) return (await response.json()) as T;
  const error = await response.json().catch(() => null) as { error?: unknown; runId?: unknown } | null;
  throw new RunRequestError(typeof error?.error === 'string' ? error.error : 'request_failed',
    typeof error?.runId === 'string' ? error.runId : null);
}

/** Starts a writer run; a 409 throws with the running run's id so the caller can follow it instead. */
export async function startRun(writerId: string): Promise<StudioRun> {
  const hint = browserZone();
  const response = await fetch(`/api/post-studio/writers/${writerId}/run${hint ? `?timeZoneHint=${encodeURIComponent(hint)}` : ''}`,
    { method: 'POST' });
  return (await read<{ run: StudioRun }>(response)).run;
}

export async function fetchRun(runId: string): Promise<StudioRun> {
  return (await read<{ run: StudioRun }>(await fetch(`/api/post-studio/runs/${runId}`))).run;
}
