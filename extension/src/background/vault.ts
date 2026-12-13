import { z } from 'zod';
import type { Session, SupportedStorage } from '@supabase/supabase-js';

/** The established session: written only by a custodian commit (login success or refresh), never by the SDK exchange. */
export const SESSION_KEY = 'postmine.extension.auth';
/** SDK working storage for the PKCE exchange and refresh; uncommitted content is discarded on restart. */
export const EXCHANGE_KEY = 'postmine.extension.auth-exchange';
export const VERIFIER_KEY = `${EXCHANGE_KEY}-code-verifier`;
const PENDING_KEY = 'postmine.extension.pending';
 
export const EPOCH_KEY = 'postmine.extension.session-epoch';
export type PendingLogin = { id: string; generation: number; createdAt: number };
export type LocalStoragePort = Pick<typeof chrome.storage.local, 'setAccessLevel' | 'get' | 'set' | 'remove'>;
const pendingSchema = z.object({ id: z.uuid(), generation: z.number().int(), createdAt: z.number().int() }).strict();
const sessionSchema = z.object({
  access_token: z.string(), refresh_token: z.string(), token_type: z.literal('bearer'),
  expires_in: z.number(), expires_at: z.number(),
  user: z.object({
    id: z.uuid(), aud: z.string(), role: z.string().optional(), is_anonymous: z.literal(false), created_at: z.string(),
    app_metadata: z.record(z.string(), z.unknown()), user_metadata: z.record(z.string(), z.unknown()),
  }),
});

/** Persist no provider credentials, emails or unnecessary identity/provider records. */
export function necessarySession(session: Session): Session {
  const metadata = session.user.user_metadata;
  return {
    access_token: session.access_token, refresh_token: session.refresh_token,
    token_type: session.token_type, expires_in: session.expires_in, expires_at: session.expires_at,
    user: {
      id: session.user.id, aud: session.user.aud, role: session.user.role,
      is_anonymous: session.user.is_anonymous, created_at: session.user.created_at,
      app_metadata: {}, user_metadata: {
        name: typeof metadata.full_name === 'string' ? metadata.full_name : typeof metadata.name === 'string' ? metadata.name : '',
        preferred_username: typeof metadata.preferred_username === 'string' ? metadata.preferred_username : typeof metadata.user_name === 'string' ? metadata.user_name : '',
        avatar_url: typeof metadata.avatar_url === 'string' ? metadata.avatar_url : null,
      },
    },
  };
}

/** Storage writes are serialized; invalidation queues behind an already-started Chrome write. */
export class AuthVault {
  readonly ready: Promise<void>;
  generation = 0;
  operationGeneration = 0;
  private writes: Promise<void> = Promise.resolve();
  constructor(private readonly local: LocalStoragePort) {
    // This is the first Chrome storage operation, before any SDK construction or vault access.
    this.ready = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }
  private write(action: () => Promise<void>, generation = this.operationGeneration): Promise<void> {
    const operation = this.writes.catch(() => undefined).then(async () => {
      await this.ready;
      if (generation === this.generation) await action();
    });
    this.writes = operation;
    return operation;
  }
  readonly storage: SupportedStorage = {
    getItem: async (key) => {
      await this.ready;
      if (key !== SESSION_KEY && key !== EXCHANGE_KEY && key !== VERIFIER_KEY && key !== `${EXCHANGE_KEY}-user`) return null;
      const data = await this.local.get(key);
      return typeof data[key] === 'string' ? data[key] : null;
    },
    setItem: (key, value) => {
      if (key !== SESSION_KEY && key !== EXCHANGE_KEY && key !== VERIFIER_KEY) return Promise.reject(new Error('invalid_vault_key'));
      const stored = key === VERIFIER_KEY ? value : JSON.stringify(necessarySession(sessionSchema.parse(JSON.parse(value))));
      return this.write(() => this.local.set({ [key]: stored }));
    },
    removeItem: (key) => this.write(() => this.local.remove(key)),
  };
  async session(): Promise<Session | null> {
    const stored = await this.storage.getItem(SESSION_KEY);
    if (!stored) return null;
    try {
      const session = sessionSchema.parse(JSON.parse(stored));
      return necessarySession(session);
    } catch { return null; }
  }
  async pending(): Promise<PendingLogin | null> {
    await this.ready;
    const data = await this.local.get(PENDING_KEY);
    const value = pendingSchema.safeParse(data[PENDING_KEY]);
    return value.success ? value.data : null;
  }
  /** An unfinished login keeps its pending marker, including a consumed attempt (empty id). */
  async pendingPresent(): Promise<boolean> {
    await this.ready;
    const data = await this.local.get(PENDING_KEY);
    return data[PENDING_KEY] !== undefined;
  }
  savePending(value: PendingLogin): Promise<void> {
    return this.write(() => this.local.set({ [PENDING_KEY]: value }));
  }
  clearPending(generation = this.operationGeneration): Promise<void> {
    return this.write(() => this.local.remove([PENDING_KEY, VERIFIER_KEY]), generation);
  }
  invalidate(): Promise<void> {
    this.generation += 1;
    const generation = this.generation;
    return this.write(() => this.local.remove([SESSION_KEY, `${SESSION_KEY}-user`, EXCHANGE_KEY, `${EXCHANGE_KEY}-user`, VERIFIER_KEY, PENDING_KEY, EPOCH_KEY]), generation);
  }
  /** The stored session epoch; written with the session it names, never derived from the runtime generation. */
  async sessionEpoch(): Promise<string | null> {
    await this.ready;
    const data = await this.local.get(EPOCH_KEY);
    return typeof data[EPOCH_KEY] === 'string' ? data[EPOCH_KEY] : null;
  }
  saveSessionEpoch(epoch: string): Promise<void> {
    return this.write(() => this.local.set({ [EPOCH_KEY]: epoch }));
  }
  /** Uncommitted SDK exchange or refresh working copies are never restored as the established session. */
  discardExchange(): Promise<void> {
    return this.write(() => this.local.remove([EXCHANGE_KEY, `${EXCHANGE_KEY}-user`, VERIFIER_KEY]));
  }
}
