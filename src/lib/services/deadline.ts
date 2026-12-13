/** The work did not settle in time. The work itself keeps running; its result is dropped. */
export class DeadlineError extends Error {
  constructor() { super('deadline'); this.name = 'DeadlineError'; }
}

/** Settles with the work's value, or rejects with a DeadlineError after `ms`, so a step never waits on a provider forever. */
export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DeadlineError()), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
