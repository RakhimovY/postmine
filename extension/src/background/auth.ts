import { AuthClient, type Session } from '@supabase/supabase-js';
import { X_LOGIN_ADDITIONAL_SCOPES } from '../../../src/lib/connections/x-scopes';
import type { AuthStatus } from '../protocol';
import { AuthVault, EXCHANGE_KEY, necessarySession, SESSION_KEY, VERIFIER_KEY } from './vault';

export class ExtensionAuthError extends Error {
  constructor(readonly status: 401 | 503, readonly code: string) { super(code); }
}
type IdentityPort = Pick<typeof chrome.identity, 'getRedirectURL' | 'launchWebAuthFlow'>;
/** The identity this build was built for: its own extension id and the Auth callback that id owns. */
export type BuildIdentity = { id: string; redirectUri: string };
type AuthConfig = { supabaseOrigin: string; anonKey: string };

/** One SDK instance, no timer, no UI SDK, and no implicit retry of a product operation. */
export class AuthCustodian {
  readonly ready: Promise<void>;
  private client!: InstanceType<typeof AuthClient>;
  private epoch: string | null = null;
  private session: Session | null = null;
  private pending = false;
  private operations: Promise<unknown> = Promise.resolve();
  private loginFlight: Promise<AuthStatus> | null = null;
  private refreshFlight: Promise<string> | null = null;
  constructor(
    readonly vault: AuthVault,
    private readonly identity: IdentityPort,
    private readonly extensionId: string,
    private readonly build: BuildIdentity,
    private readonly config: AuthConfig,
    private readonly onChange: (status: AuthStatus) => void,
    private readonly fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {
    this.ready = this.restore();
  }
  private async restore() {
    await this.vault.ready;
    // Chrome cannot resume a lost launchWebAuthFlow promise, and an exchange interrupted before its commit has no established session:
    // a pending marker means the login never committed, so every uncommitted credential is discarded and the restart is signed out (r6 F4).
    if (await this.vault.pendingPresent()) await this.vault.invalidate();
    else await this.vault.discardExchange();
    this.client = new AuthClient({
      url: `${this.config.supabaseOrigin}/auth/v1`,
      headers: { apikey: this.config.anonKey, Authorization: `Bearer ${this.config.anonKey}` },
      storage: this.vault.storage, storageKey: EXCHANGE_KEY, flowType: 'pkce',
      persistSession: true, autoRefreshToken: false, detectSessionInUrl: false,
      fetch: (input, init) => this.fetchImpl(input, { ...init, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) }),
      debug: false,
    });
    await this.client.initialize();
    this.session = await this.vault.session();
    this.epoch = this.session ? await this.restoreEpoch() : null;
  }
  /** The stored epoch of the restored session; a session established before epochs existed gets one now and keeps it across restarts. */
  private async restoreEpoch(): Promise<string> {
    const stored = await this.vault.sessionEpoch();
    if (stored) return stored;
    const epoch = crypto.randomUUID();
    await this.vault.saveSessionEpoch(epoch);
    return epoch;
  }
   
  sessionEpoch(): string | null { return this.session ? this.epoch : null; }
  status(): AuthStatus {
    const user = this.session?.user;
    return {
      state: this.pending ? 'pending' : user ? 'signed_in' : 'signed_out',
      identity: user ? {
        id: user.id, name: String(user.user_metadata.name ?? ''), handle: String(user.user_metadata.preferred_username ?? ''),
        avatarUrl: typeof user.user_metadata.avatar_url === 'string' ? user.user_metadata.avatar_url : null,
      } : null,
    };
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.operations.catch(() => undefined).then(async () => {
      this.vault.operationGeneration = this.vault.generation;
      return action();
    });
    this.operations = operation;
    return operation;
  }
  login(): Promise<AuthStatus> {
    if (this.loginFlight) return this.loginFlight;
    const generation = this.vault.generation;
    this.pending = true;
    this.onChange(this.status());
    const flight = this.serial(async () => {
      await this.ready;
      if (generation !== this.vault.generation) throw new ExtensionAuthError(401, 'login_cancelled');
      if (this.extensionId !== this.build.id || this.identity.getRedirectURL('auth/callback') !== this.build.redirectUri)
        throw new ExtensionAuthError(401, 'invalid_extension_identity');
      const attempt = { id: crypto.randomUUID(), generation, createdAt: Date.now() };
      await this.vault.clearPending();
      await this.vault.savePending(attempt);
      const authorization = await this.client.signInWithOAuth({ provider: 'x', options: {
        redirectTo: this.build.redirectUri, skipBrowserRedirect: true, scopes: X_LOGIN_ADDITIONAL_SCOPES.join(' '),
      } });
      if (authorization.error || !authorization.data.url) throw new ExtensionAuthError(503, 'login_unavailable');
      const result = await this.identity.launchWebAuthFlow({ url: authorization.data.url, interactive: true });
      const pending = await this.vault.pending();
      if (!result || generation !== this.vault.generation || pending?.id !== attempt.id || pending.generation !== generation
        || Date.now() - pending.createdAt >= 600000 || !await this.vault.storage.getItem(VERIFIER_KEY))
        throw new ExtensionAuthError(401, 'login_cancelled');
      const callback = new URL(result);
      if (`${callback.origin}${callback.pathname}` !== this.build.redirectUri || callback.hash
        || callback.username || callback.password || callback.searchParams.getAll('code').length !== 1
        || callback.searchParams.has('error') || callback.searchParams.has('access_token') || callback.searchParams.has('refresh_token'))
        throw new ExtensionAuthError(401, 'invalid_callback');
      const code = callback.searchParams.get('code');
      if (!code) throw new ExtensionAuthError(401, 'invalid_callback');
      // Consume the attempt before exchange, while leaving SDK-managed verifier custody intact.
      await this.vault.savePending({ ...attempt, id: '' });
      const exchanged = await this.client.exchangeCodeForSession(code);
      if (exchanged.error || !exchanged.data.session) throw new ExtensionAuthError(401, 'login_unavailable');
      const verified = await this.client.getUser(exchanged.data.session.access_token);
      if (verified.error || verified.data.user?.id !== exchanged.data.session.user.id || verified.data.user.is_anonymous !== false)
        throw new ExtensionAuthError(401, 'login_unavailable');
      if (generation !== this.vault.generation) throw new ExtensionAuthError(401, 'login_cancelled');
      const session = necessarySession({ ...exchanged.data.session, user: verified.data.user });
       
      const epoch = crypto.randomUUID();
      await this.vault.saveSessionEpoch(epoch);
      await this.vault.storage.setItem(SESSION_KEY, JSON.stringify(session));
      if (generation !== this.vault.generation) throw new ExtensionAuthError(401, 'login_cancelled');
      await this.vault.clearPending(this.vault.generation);
      await this.vault.discardExchange();
      this.session = session;
      this.epoch = epoch;
      this.pending = false;
      return this.status();
    }).catch(async (error: unknown) => {
      if (generation === this.vault.generation) {
        this.session = null;
        await this.vault.invalidate();
      }
      throw error instanceof ExtensionAuthError ? error : new ExtensionAuthError(401, 'login_cancelled');
    }).finally(async () => {
      this.pending = false;
      await this.vault.clearPending(this.vault.generation);
      this.onChange(this.status());
      this.loginFlight = null;
    });
    this.loginFlight = flight;
    return flight;
  }
  async accessToken(): Promise<string> {
    await this.ready;
    const session = this.session;
    if (!session) throw new ExtensionAuthError(401, 'login_required');
    if (session.expires_at! > Date.now() / 1000) return session.access_token;
    if (this.refreshFlight) return this.refreshFlight;
    const generation = this.vault.generation;
    const flight = this.serial(async () => {
      if (generation !== this.vault.generation) throw new ExtensionAuthError(401, 'login_required');
      // refreshSession first loads (and refreshes) an expired stored session before rotating its supplied token again.
      // The SDK's public setSession expiry path performs one exchange on this exact persisted chain.
      const refreshed = await this.client.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
      if (generation !== this.vault.generation) throw new ExtensionAuthError(401, 'login_required');
      if (refreshed.error || !refreshed.data.session) {
        const status = refreshed.error?.status;
        if (refreshed.error && status !== 400 && status !== 401 && status !== 403)
          throw new ExtensionAuthError(503, 'authentication_unavailable');
        await this.clear();
        throw new ExtensionAuthError(401, 'login_required');
      }
      const next = necessarySession(refreshed.data.session);
      if (next.user.id !== session.user.id || next.user.is_anonymous !== false) {
        await this.clear();
        throw new ExtensionAuthError(401, 'login_required');
      }
      await this.vault.storage.setItem(SESSION_KEY, JSON.stringify(next));
      if (generation !== this.vault.generation) throw new ExtensionAuthError(401, 'login_required');
      this.session = next;
      this.onChange(this.status());
      return next.access_token;
    }).finally(() => { this.refreshFlight = null; });
    this.refreshFlight = flight;
    return flight;
  }
  async clear(): Promise<void> {
    this.session = null;
    this.epoch = null;
    this.pending = false;
    await this.vault.invalidate();
    this.onChange(this.status());
  }
  async logout(): Promise<{ revoked: boolean }> {
    const token = this.session?.access_token;
    await this.clear();
    // Revoke this exact old session without refreshing or affecting the website's chain.
    if (!token) return { revoked: false };
    try {
      const { error } = await this.client.admin.signOut(token, 'local');
      return { revoked: error === null };
    } catch { return { revoked: false }; }
  }
}
