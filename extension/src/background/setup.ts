import { z } from 'zod';
import type { ApiRequest, SetupState } from '../protocol';
import type { AuthCustodian } from './auth';

const PROBE_TIMEOUT_MS = 15_000;
const COALESCE_MS = 2_000;
 
export const SETUP_KEY = 'postmine.extension.setup';
const recordSchema = z.object({ ownerId: z.uuid(), sessionEpoch: z.uuid() }).strict();
export type SetupStorage = Pick<typeof chrome.storage.local, 'get' | 'set' | 'remove'>;

type Known = Exclude<SetupState, 'unknown'>;
 
// epoch is the live session epoch the observation belongs to: a new sign-in (new epoch) never inherits an older observation.
type Observation = { ownerId: string; setup: Known; revision: number; generation: number; epoch: string | null; settledAt: number | null };
type Flight = { ownerId: string; generation: number; epoch: string | null; promise: Promise<void> };



export class SetupGate {
  private observed: Observation | null = null;
  private revision = 0;
  private flight: Flight | null = null;
  private readonly probeRequests = new Set<string>();
  /** Storage operations run one at a time in call order, so a removal queued by a refusal always lands after an earlier write. */
  private storage: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly auth: AuthCustodian,
    private readonly request: (command: ApiRequest, signal: AbortSignal) => Promise<Response>,
    private readonly changed: () => void,
    private readonly store: SetupStorage,
  ) {}

  /** The owner's setup in the current vault generation and session epoch; `unknown` until a probe or refusal settles. */
  stateFor(ownerId: string): SetupState {
    const current = this.observed;
    return this.current(current, ownerId) ? current.setup : 'unknown';
  }

  /** Probes the server, joining the owner's single in-flight probe, or returns a result settled within the last 2 s. A `complete` never probes. */
  refresh(ownerId: string): Promise<void> {
    const generation = this.auth.vault.generation;
    const epoch = this.auth.sessionEpoch();
    const current = this.observed;
    if (current && this.current(current, ownerId) && (current.setup === 'complete'
      || (current.settledAt !== null && Date.now() - current.settledAt < COALESCE_MS))) return Promise.resolve();
    if (this.flight?.ownerId === ownerId && this.flight.generation === generation && this.flight.epoch === epoch) return this.flight.promise;
    return this.probe(ownerId, generation, epoch);
  }

  /**
   * A 403 onboarding_required from an extension request. The in-flight probe's own refusal is settled by the probe itself;
   * any other refusal is a newer observation: required now, older probes lose, and a stored or cached complete is dropped.
   */
  refuse(ownerId: string, generation: number, requestId?: string): void {
    if (generation !== this.auth.vault.generation) return;
    if (requestId !== undefined && this.probeRequests.has(requestId)) return;
    this.record(ownerId, 'required', generation, null, this.auth.sessionEpoch());
  }

  /** Sign-out forgets the owner and its stored record; in-flight probes are discarded by the generation and revision checks. */
  reset(): void {
    this.observed = null;
    this.revision += 1;
    this.forget();
  }

  /** The observation is the owner's and belongs to the live generation and session epoch. */
  private current(observation: Observation | null, ownerId: string): observation is Observation {
    return observation !== null && observation.ownerId === ownerId && observation.generation === this.auth.vault.generation
      && observation.epoch === this.auth.sessionEpoch();
  }

  private probe(ownerId: string, generation: number, epoch: string | null): Promise<void> {
    const startRevision = this.revision;
    const flight: Flight = { ownerId, generation, epoch, promise: Promise.resolve() };
    flight.promise = this.adopt(ownerId, generation, startRevision, epoch)
      .then((adopted) => { if (!adopted) return this.observe(ownerId, generation, startRevision, epoch); })
      .finally(() => { if (this.flight === flight) this.flight = null; });
    this.flight = flight;
    return flight.promise;
  }

  /** Adopts the stored complete for this owner and the probe's epoch; any other stored value is deleted and not adopted. */
  private async adopt(ownerId: string, generation: number, startRevision: number, epoch: string | null): Promise<boolean> {
    if (!await this.stored(ownerId, epoch)) return false;
    if (this.still(generation, startRevision, epoch)) this.record(ownerId, 'complete', generation, null, epoch);
    return true;
  }

  /** Whether the stored record names this owner and the probe's epoch, which must still be the live one. A storage failure is no hit. */
  private async stored(ownerId: string, epoch: string | null): Promise<boolean> {
    let value: unknown;
    try {
      value = (await this.serialize(() => this.store.get(SETUP_KEY)))[SETUP_KEY];
    } catch { return false; }
    if (value === undefined) return false;
    const record = recordSchema.safeParse(value);
    if (record.success && epoch !== null && record.data.ownerId === ownerId && record.data.sessionEpoch === epoch) return true;
    this.forget();
    return false;
  }

  private observe(ownerId: string, generation: number, startRevision: number, epoch: string | null): Promise<void> {
    const requestId = crypto.randomUUID();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    return this.read(ownerId, requestId, controller.signal)
      .catch((): Known | 'signed_out' => 'unavailable')
      .then((setup) => this.settle(ownerId, generation, startRevision, epoch, setup))
      .finally(() => clearTimeout(timer));
  }

  private async read(ownerId: string, requestId: string, signal: AbortSignal): Promise<Known | 'signed_out'> {
    this.probeRequests.add(requestId);
    try {
      const response = await this.request({ type: 'COMPOSER_REQUEST', id: requestId, path: '/api/onboarding', method: 'GET', ownerId }, signal);
      if (response.status === 401) return 'signed_out';
      if (response.status === 403) {
        const refusal = await response.json().catch(() => null) as { error?: unknown } | null;
        return refusal?.error === 'onboarding_required' ? 'required' : 'unavailable';
      }
      if (response.status !== 200) return 'unavailable';
      const body = await response.json().catch(() => null) as { completedAt?: unknown } | null;
      return typeof body?.completedAt === 'string' ? 'complete' : 'unavailable';
    } finally {
      this.probeRequests.delete(requestId);
    }
  }

  /** A probe's answer applies only while its generation, revision and session epoch are still the live ones. */
  private settle(ownerId: string, generation: number, startRevision: number, epoch: string | null, setup: Known | 'signed_out'): void {
    if (setup === 'signed_out' || !this.still(generation, startRevision, epoch)) return;
    this.record(ownerId, setup, generation, Date.now(), epoch);
    if (setup === 'complete' && epoch !== null) this.remember(ownerId, epoch);
  }

  private still(generation: number, startRevision: number, epoch: string | null): boolean {
    return generation === this.auth.vault.generation && startRevision === this.revision && epoch === this.auth.sessionEpoch();
  }

  private record(ownerId: string, setup: Known, generation: number, settledAt: number | null, epoch: string | null): void {
    this.revision += 1;
    this.observed = { ownerId, setup, revision: this.revision, generation, epoch, settledAt };
    if (setup !== 'complete') this.forget();
    this.changed();
  }

  private remember(ownerId: string, sessionEpoch: string): void {
    this.background(() => this.store.set({ [SETUP_KEY]: { ownerId, sessionEpoch } }));
  }

  private forget(): void {
    this.background(() => this.store.remove(SETUP_KEY));
  }

  /** A storage write that cannot fail the gate: the in-memory observation still applies. */
  private background(action: () => Promise<unknown>): void {
    void this.serialize(action).catch(() => undefined);
  }

  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const run = this.storage.then(action);
    this.storage = run.catch(() => undefined);
    return run;
  }
}
