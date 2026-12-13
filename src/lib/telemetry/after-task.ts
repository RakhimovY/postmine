


import { logError } from '@/lib/log';

/** One background task: a throw or rejection is logged under `domain`/`stage`, never discarded. */
export function afterTask(domain: string, stage: string, task: () => unknown): () => Promise<void> {
  return async () => {
    try {
      await task();
    } catch (err) {
      logError(domain, stage, err);
    }
  };
}

/**
 * Several independent background tasks, each started at once. `Promise.allSettled` alone would
 * discard a rejection; here every rejected task is logged under `domain`/`stage`, and a failing
 * task never stops its siblings.
 */
export function afterAll(domain: string, stage: string, tasks: Array<() => unknown>): () => Promise<void> {
  return async () => {
    await Promise.all(tasks.map((task) => afterTask(domain, stage, task)()));
  };
}
