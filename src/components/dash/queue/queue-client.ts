import { putQueueScheduleResponseSchema, queueScheduleResponseSchema, slotsResponseSchema, type QueueSchedule } from '@/lib/queue/contract';
import { initialQueueSchedule } from '@/lib/queue/schedule-model';
import type { Coverage } from '@/lib/x-analytics/aggregates';
import type { ScheduleValue } from './schedule-writer';
import { QueueWriteError } from './schedule-writer';
import { RetiredTabRead, type TabMemory } from '../tab-memory';

export type QueueHour = { hour: number; posts: number; views: number | null; complete: boolean };
export type QueueActivity = { hours: QueueHour[]; coverage: Coverage | null };

/** The request transport: the website uses fetch; the panel installs one that names the owner's project on Bearer (a Bearer caller has no website cookie). */
let send: (path: string, init?: RequestInit) => Promise<Response> = (path, init) => fetch(path, init);
export function setQueueTransport(transport: typeof send): void { send = transport; }

async function request(url: string, init?: RequestInit) {
  const response = await send(url, init);
  const body = await response.json();
  if (!response.ok) throw new QueueWriteError(typeof body.error === 'string' ? body.error : 'queue_request_failed', response.status);
  return body;
}

/** A transient first-save failure (503 lock/statement timeout, network drop) is retried once; validation and conflicts never are. */
function isTransientQueueWrite(error: unknown): boolean {
  return error instanceof QueueWriteError ? error.status === 503 : error instanceof TypeError;
}

const ensuring = new Map<TabMemory | null, { promise: Promise<QueueSchedule>; consumers: Set<() => boolean> }>();
export const queueClient = {
  async read() {
    return queueScheduleResponseSchema.parse(await request('/api/queue/schedule')).schedule;
  },
  /** Read-only: the saved schedule, or (none saved yet) the account's initial-pattern seed. Never writes. */
  async layout(): Promise<{ schedule: QueueSchedule | null; seed: string | null }> {
    const { schedule, seed } = queueScheduleResponseSchema.parse(await request('/api/queue/schedule'));
    return { schedule, seed: seed ?? null };
  },
  

  ensure(timeZone: string, memory: TabMemory | null = null, active: () => boolean = () => true): Promise<QueueSchedule> {
    const pending = ensuring.get(memory);
    if (pending) { pending.consumers.add(active); return pending.promise; }
    const consumers = new Set([active]);
    const canContinue = () => {
      if (memory?.active === false) return false;
      for (const consumer of consumers) if (consumer()) return true;
      return false;
    };
    const promise = (async () => {
      const { schedule, seed } = queueScheduleResponseSchema.parse(await request('/api/queue/schedule'));
      if (!canContinue()) throw new RetiredTabRead();
      if (schedule) return schedule;
      try {
        const initial = { rows: initialQueueSchedule(seed ?? ''), timeZone };
        memory?.invalidate('queue-layout', 'queue-slots', 'queue-calendar', 'queue-lists');
        // One silent retry for a transient failure; the second failure reaches Home's single error toast.
        const result = await queueClient.put(initial, 0).catch((error: unknown) => {
          if (!isTransientQueueWrite(error)) throw error;
          if (!canContinue()) throw new RetiredTabRead();
          return queueClient.put(initial, 0);
        });
        memory?.invalidate('queue-layout', 'queue-slots', 'queue-calendar', 'queue-lists');
        return result.schedule;
      } catch (error) {
        const saved = error instanceof QueueWriteError && error.status === 409 ? await queueClient.read() : null;
        if (saved) return saved;
        throw error;
      }
    })().finally(() => { if (ensuring.get(memory)?.promise === promise) ensuring.delete(memory); });
    ensuring.set(memory, { promise, consumers });
    return promise;
  },
  async put(value: ScheduleValue, expectedRevision: number) {
    return putQueueScheduleResponseSchema.parse(await request('/api/queue/schedule', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...value, expectedRevision }),
    }));
  },
  async slots(fromUtc: string, toUtc: string) {
    return slotsResponseSchema.parse(await request(`/api/queue/slots?${new URLSearchParams({ fromUtc, toUtc })}`)).slots;
  },
  async activity(timeZone: string): Promise<QueueActivity> {
    return request(`/api/queue/activity?${new URLSearchParams({ timeZone })}`);
  },
};
