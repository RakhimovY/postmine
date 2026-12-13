import type { PutQueueScheduleResponse, QueueSchedule, QueueScheduleRow } from '@/lib/queue/contract';
import { scheduleRowsEqual, validateSchedule } from '@/lib/queue/schedule-model';

export type ScheduleValue = { rows: QueueScheduleRow[]; timeZone: string };
export class QueueWriteError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

/** One `dashboard.queue` description per failed schedule write, shared by every writer owner. */
export function scheduleFailureKey(error: Error): 'errors.reloadFailed' | 'errors.conflict' | 'errors.requestFailed' {
  return error.message === 'queue_conflict_reload_failed' ? 'errors.reloadFailed'
    : error instanceof QueueWriteError && error.status === 409 ? 'errors.conflict' : 'errors.requestFailed';
}

/** One CAS lane. Generate drains this lane before it may snapshot a Discard baseline. */
export class ScheduleWriter {
  saved: QueueSchedule | null;
  value: ScheduleValue;
  private pending: { value: ScheduleValue; kind: 'manual' | 'candidate' } | null = null;
  private flight: Promise<void> | null = null;
  private timer: number | undefined;
  private disposed = false;
  private failureReported = false;
  constructor(saved: QueueSchedule | null, timeZone: string, private readonly io: {
    read(): Promise<QueueSchedule | null>;
    put(value: ScheduleValue, expectedRevision: number): Promise<PutQueueScheduleResponse>;
    changed(value: ScheduleValue, saving: boolean): void;
    acknowledged(schedule: QueueSchedule): void;
    moved(): void;
    failed(error: Error): void;
  }) {
    this.saved = saved;
    this.value = saved ?? { rows: [], timeZone };
  }

  edit(value: ScheduleValue): void {
    this.value = value;
    this.pending = { value, kind: 'manual' };
    clearTimeout(this.timer);
    this.io.changed(value, true);
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      void this.drain('autosave').catch(() => { /* The writer reports once per failure episode. */ });
    }, 500);
  }

  async drain(kind: 'explicit' | 'autosave' = 'explicit'): Promise<QueueSchedule | null> {
    try {
      return await this.drainWrites();
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error('queue_save_failed');
      if (kind === 'explicit' || !this.failureReported) this.io.failed(error);
      this.failureReported = true;
      throw error;
    }
  }

  private async drainWrites(): Promise<QueueSchedule | null> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.flight) await this.flight;
    if (!this.pending) return this.saved;
    const flight = this.flush();
    this.flight = flight;
    try { await flight; } finally { if (this.flight === flight) this.flight = null; }
    // An edit arriving as the last acknowledgement settles belongs to this same drain.
    if (this.pending) return this.drainWrites();
    return this.saved;
  }

  private async flush(): Promise<void> {
    try {
      while (this.pending) {
        const next = this.pending;
        this.pending = null;
        const normalized = { rows: validateSchedule(next.value.rows, next.value.timeZone), timeZone: next.value.timeZone };
        if (next.kind === 'manual' && this.saved && this.saved.timeZone === normalized.timeZone && scheduleRowsEqual(this.saved.rows, normalized.rows)) continue;
        const response = await this.io.put(normalized, this.saved?.revision ?? 0);
        this.failureReported = false;
        this.saved = response.schedule;
        this.io.acknowledged(response.schedule);
        if (response.moved.length) this.io.moved();
      }
      if (!this.disposed) this.io.changed(this.value, false);
    } catch (cause) {
      this.pending = null;
      clearTimeout(this.timer);
      this.timer = undefined;
      let error = cause instanceof Error ? cause : new Error('queue_save_failed');
      if (error instanceof QueueWriteError && error.status === 409) {
        try {
          this.saved = await this.io.read();
          this.value = this.saved ?? { rows: [], timeZone: this.value.timeZone };
        } catch {
          // Do not resume stale edits if authoritative reconciliation is unavailable.
          error = new Error('queue_conflict_reload_failed');
          this.value = this.saved ?? { rows: [], timeZone: this.value.timeZone };
        }
      } else {
        this.value = this.saved ?? { rows: [], timeZone: this.value.timeZone };
      }
      this.pending = null;
      clearTimeout(this.timer);
      this.timer = undefined;
      if (!this.disposed) this.io.changed(this.value, false);
      throw error;
    }
  }

  async keep(value: ScheduleValue): Promise<void> {
    await this.drain();
    this.value = value;
    this.pending = { value, kind: 'candidate' };
    this.io.changed(value, true);
    await this.drain();
  }

  /** Discard changes presentation only: the acknowledged revision remains untouched. */
  showSaved(): void {
    this.value = this.saved ?? { rows: [], timeZone: this.value.timeZone };
    if (!this.disposed) this.io.changed(this.value, false);
  }

  dispose(): void {
    this.disposed = true;
    // Closing discards a candidate only; manual edits still finish through the same CAS lane.
    void this.drain('autosave').catch(() => {});
  }
}
