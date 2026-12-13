import {
  homeCardCommandSchema, homeDraftPatchSchema, homeDraftViewSchema, homeIdSchema,
  homeEnterCommandSchema, homePrepareCommandSchema, homeViewSchema,
  type HomeCardCommand, type HomeDraftPatch, type HomeDraftView, type HomeEnterCommand, type HomePrepareCommand, type HomeView,
} from '@/lib/home/contract';

export class HomeRequestError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = 'HomeRequestError';
  }
}

/** Names the dead end a recovery read answers, for the request log only; the route ignores it. */
export type HomeRecoverGuard = 'unavailable' | 'entry-deadline' | 'visible';

export interface HomeClient {
  read(signal: AbortSignal, recover?: HomeRecoverGuard): Promise<HomeView>;
  enter(command: HomeEnterCommand, signal: AbortSignal): Promise<HomeView>;
  prepare(command: HomePrepareCommand, signal: AbortSignal): Promise<HomeView>;
  dismiss(cardId: string, command: Extract<HomeCardCommand, { action: 'dismiss' }>): Promise<HomeView>;
  readDraft(draftRefId: string, signal: AbortSignal): Promise<HomeDraftView>;
  saveDraft(draftRefId: string, command: HomeDraftPatch): Promise<HomeDraftView>;
}

/** `projectId` is the extension's explicit project for ENTRY (a Bearer caller has no website project cookie); the website omits it. */
export function createHomeClient(fetchImpl: typeof fetch = fetch, projectId?: string): HomeClient {
  async function request(path: string, method: string, signal?: AbortSignal, body?: unknown): Promise<unknown> {
    const response = await fetchImpl(path, {
      method, signal, cache: 'no-store',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const payload: unknown = await response.json();
    if (!response.ok) {
      const code = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error : 'home_request_failed';
      throw new HomeRequestError(response.status, code);
    }
    return payload;
  }
  const draftPath = (id: string) => `/api/home/drafts/${homeIdSchema.parse(id)}`;
  const enterPath = projectId ? `/api/home/enter?${new URLSearchParams({ projectId })}` : '/api/home/enter';
  return {
    async read(signal, recover) { return homeViewSchema.parse(await request(recover ? `/api/home?recover=${recover}` : '/api/home', 'GET', signal)); },
    async enter(command, signal) {
      return homeViewSchema.parse(await request(enterPath, 'POST', signal, homeEnterCommandSchema.parse(command)));
    },
    async prepare(command, signal) {
      return homeViewSchema.parse(await request('/api/home/prepare', 'POST', signal, homePrepareCommandSchema.parse(command)));
    },
    async dismiss(cardId, command) {
      return homeViewSchema.parse(await request(`/api/home/cards/${homeIdSchema.parse(cardId)}`, 'PATCH', undefined, homeCardCommandSchema.parse(command)));
    },
    async readDraft(id, signal) { return homeDraftViewSchema.parse(await request(draftPath(id), 'GET', signal)); },
    async saveDraft(id, command) { return homeDraftViewSchema.parse(await request(draftPath(id), 'PATCH', undefined, homeDraftPatchSchema.parse(command))); },
  };
}
