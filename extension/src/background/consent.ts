import type { ApiRequest, PublicReply } from '../protocol';
import type { AuthCustodian } from './auth';

const PATH = '/api/engage/consent';
const REFUSED: PublicReply = { status: 401, body: { error: 'unauthorized' } };

/** The transport's one request path (owner, token and generation checks live there), as the consent gate uses it. */
type Requester = { request(command: ApiRequest, signal: AbortSignal): Promise<Response> };

function acceptedAtOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('acceptedAt' in body)) return null;
  return typeof body.acceptedAt === 'string' && body.acceptedAt.length > 0 ? body.acceptedAt : null;
}



export class EngageConsent {
  private readonly recorded = new Map<string, string>();
  constructor(private readonly auth: AuthCustodian, private readonly transport: Requester) {}

  /** Sign-out forgets every owner's positive answer. */
  reset(): void {
    this.recorded.clear();
  }

  /** The owner's consent: the cached positive answer, or the server's fresh read. */
  async status(ownerId: string): Promise<PublicReply> {
    // Owner binding first: a command for an account other than the signed-in one is refused, cached or not.
    if (ownerId !== this.auth.status().identity?.id) return REFUSED;
    const cached = this.recorded.get(ownerId);
    if (cached !== undefined) return { status: 200, body: { acceptedAt: cached } };
    return this.send('GET', ownerId);
  }

  /** Records the owner's consent on the server; the recorded instant becomes the owner's positive answer. */
  async accept(ownerId: string): Promise<PublicReply> {
    if (ownerId !== this.auth.status().identity?.id) return REFUSED;
    return this.send('POST', ownerId);
  }

  private async send(method: 'GET' | 'POST', ownerId: string): Promise<PublicReply> {
    const generation = this.auth.vault.generation;
    const response = await this.transport.request({ type: 'COMPOSER_REQUEST', id: crypto.randomUUID(), path: PATH, method, ownerId }, new AbortController().signal);
    const body: unknown = await response.json().catch(() => null);
    if (response.status !== 200 || generation !== this.auth.vault.generation) return { status: response.status, body };
    const acceptedAt = acceptedAtOf(body);
    if (acceptedAt !== null) this.recorded.set(ownerId, acceptedAt);
    // Reconcile with the newest positive consent: a GET that settles after a recorded POST must not reopen the consent.
    const known = this.recorded.get(ownerId);
    return known === undefined ? { status: 200, body } : { status: 200, body: { acceptedAt: known } };
  }
}
