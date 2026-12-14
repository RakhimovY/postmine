


import type {
  ComposerEntry,
  ComposerListResponse,
  ComposerPart,
  ComposerTab,
  ComposerThreadOptions,
} from '@/lib/composer-drafts/contract';
import type { DstCandidate } from '@/lib/posts/schedule-wire';

// The wire types are S1's (`src/lib/composer-drafts/contract.ts`); the client adds only outcomes.
export type {
  ComposerEntry, ComposerEntryStatus, ComposerGif, ComposerPart, ComposerPoll, ComposerThreadOptions,
} from '@/lib/composer-drafts/contract';
export type ComposerListTab = Exclude<ComposerTab, 'failed'>;
export type ComposerListPage = ComposerListResponse;
export type ComposerCounts = ComposerListResponse['counts'];
export type ComposerDstCandidate = DstCandidate;

export type ComposerEditableFields = {
  parts?: ComposerPart[];
  title?: string;
  scratchpad?: string;
  threadOptions?: ComposerThreadOptions;
};
type ComposerCreateFields = ComposerEditableFields & { parts: ComposerPart[]; forPublish?: boolean } & (
  | { homeDraftRefId?: string; studioPostId?: never }
  | { studioPostId: string; homeDraftRefId?: never }
);

/** A schedule target: the next free slot, or a wall-clock time the server resolves in `timeZone`. */
export type ComposerScheduleTarget =
  | { mode: 'next'; displayTimezone: string }
  | { mode: 'at'; localDate: string; localTime: string; timeZone: string; selectedOffsetMinutes?: number };

export type SchedulePreview = { previewId: string; at: string; label: string; blockers: string[] };
export type PublishPreview = {
  previewId: string;
  parts: { text: string; weightedLength: number; photos: number; gif: boolean; poll: boolean }[];
  blockers: string[];
};

export type DstOutcome = { kind: 'dst'; error: 'dst_ambiguous' | 'dst_gap'; candidates: ComposerDstCandidate[] };
export type PatchOutcome =
  | { kind: 'saved'; entry: ComposerEntry }
  | { kind: 'stale'; entry: ComposerEntry }
  | { kind: 'not_editable' };
export type DeleteOutcome = { kind: 'deleted' } | { kind: 'x_delete_failed'; detail: string };
export type SchedulePreviewOutcome = { kind: 'preview'; preview: SchedulePreview } | DstOutcome;
export type RescheduleOutcome = { kind: 'rescheduled'; entries: ComposerEntry[] } | DstOutcome;



export const ATTENTION_ACKNOWLEDGED = 'x-postmine-attention-acknowledged';
export function attentionAcknowledged(response: Response): boolean {
  return response.headers.get(ATTENTION_ACKNOWLEDGED) === '1';
}

export class ComposerRequestError extends Error {
  /** An onboarding refusal already announced for this request: the caller shows no generic failure. */
  constructor(readonly status: number, readonly code: string, readonly detail: string | null = null, readonly acknowledged = false) {
    super(detail ?? code);
    this.name = 'ComposerRequestError';
  }
}

export type ComposerFetch = (input: string, init?: RequestInit) => Promise<Response>;

const DRAFTS = '/api/composer/drafts';

async function readBody(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 204) return {};
  try {
    const body: unknown = await response.json();
    return body && typeof body === 'object' ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function failure(response: Response, body: Record<string, unknown>): ComposerRequestError {
  const code = typeof body.error === 'string' ? body.error : `http_${response.status}`;
  const detail = typeof body.detail === 'string' ? body.detail : typeof body.message === 'string' ? body.message : null;
  const acknowledged = attentionAcknowledged(response) && response.status === 403 && code === 'onboarding_required';
  return new ComposerRequestError(response.status, code, detail, acknowledged);
}

function dstOutcome(response: Response, body: Record<string, unknown>): DstOutcome | null {
  if (response.status !== 409) return null;
  if (body.error !== 'dst_ambiguous' && body.error !== 'dst_gap') return null;
  return { kind: 'dst', error: body.error, candidates: Array.isArray(body.candidates) ? body.candidates as ComposerDstCandidate[] : [] };
}

export interface ComposerClient {
  list(tab: ComposerTab, cursor?: string | null): Promise<ComposerListPage>;
  /** One entry by id for the owner, or null when it is foreign, deleted or unknown (404). */
  get(id: string): Promise<ComposerEntry | null>;
  create(fields: ComposerCreateFields): Promise<ComposerEntry>;
  patch(id: string, expectedRevision: number, fields: ComposerEditableFields): Promise<PatchOutcome>;
  remove(id: string): Promise<DeleteOutcome>;
  nextSlot(timeZone: string): Promise<{ at: string; label: string }>;
  schedulePreview(id: string, target: ComposerScheduleTarget): Promise<SchedulePreviewOutcome>;
  schedule(id: string, previewId: string): Promise<ComposerEntry>;
  unschedule(id: string): Promise<ComposerEntry>;
  reschedule(ids: readonly string[], target: ComposerScheduleTarget): Promise<RescheduleOutcome>;
  publishPreview(id: string): Promise<PublishPreview>;
  publish(id: string, previewId: string): Promise<ComposerEntry>;
  /** Resumes a failed (partial/unknown) publication; finished parts are never re-posted. */
  publishRetry(id: string): Promise<ComposerEntry>;
}

export function createComposerClient(fetchImpl: ComposerFetch = (input, init) => fetch(input, init)): ComposerClient {
  const send = async (url: string, method: string, payload?: unknown) => {
    const response = await fetchImpl(url, {
      method,
      headers: payload === undefined ? undefined : { 'content-type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return { response, body: await readBody(response) };
  };
  const entryOf = async (url: string, method: string, payload?: unknown) => {
    const { response, body } = await send(url, method, payload);
    if (!response.ok) throw failure(response, body);
    return body as unknown as ComposerEntry;
  };
  const one = (id: string) => `${DRAFTS}/${encodeURIComponent(id)}`;

  return {
    async list(tab: ComposerTab, cursor: string | null = null): Promise<ComposerListPage> {
      const query = new URLSearchParams({ tab });
      if (cursor) query.set('cursor', cursor);
      const { response, body } = await send(`${DRAFTS}?${query}`, 'GET');
      if (!response.ok) throw failure(response, body);
      return body as unknown as ComposerListPage;
    },
    create(fields) {
      return entryOf(DRAFTS, 'POST', fields);
    },
    async patch(id: string, expectedRevision: number, fields: ComposerEditableFields): Promise<PatchOutcome> {
      const { response, body } = await send(one(id), 'PATCH', { expectedRevision, ...fields });
      if (response.ok) return { kind: 'saved', entry: body as unknown as ComposerEntry };
      if (response.status === 409 && body.error === 'stale_revision' && body.entry) return { kind: 'stale', entry: body.entry as ComposerEntry };
      if (response.status === 409 && body.error === 'not_editable') return { kind: 'not_editable' };
      throw failure(response, body);
    },
    async remove(id: string): Promise<DeleteOutcome> {
      const { response, body } = await send(one(id), 'DELETE');
      if (response.ok) return { kind: 'deleted' };
      if (response.status === 502 && body.error === 'x_delete_failed') {
        return { kind: 'x_delete_failed', detail: typeof body.detail === 'string' ? body.detail : '' };
      }
      throw failure(response, body);
    },
    async get(id: string): Promise<ComposerEntry | null> {
      const { response, body } = await send(one(id), 'GET');
      if (response.status === 404) return null;
      if (!response.ok) throw failure(response, body);
      return body as unknown as ComposerEntry;
    },
    async nextSlot(timeZone: string): Promise<{ at: string; label: string }> {
      const { response, body } = await send(`/api/composer/slots/next?${new URLSearchParams({ timeZone })}`, 'GET');
      if (!response.ok) throw failure(response, body);
      return body as unknown as { at: string; label: string };
    },
    async schedulePreview(id: string, target: ComposerScheduleTarget): Promise<SchedulePreviewOutcome> {
      const { response, body } = await send(`${one(id)}/schedule/preview`, 'POST', target);
      if (response.ok) return { kind: 'preview', preview: body as unknown as SchedulePreview };
      const dst = dstOutcome(response, body);
      if (dst) return dst;
      throw failure(response, body);
    },
    schedule(id: string, previewId: string): Promise<ComposerEntry> {
      return entryOf(`${one(id)}/schedule`, 'POST', { previewId });
    },
    unschedule(id: string): Promise<ComposerEntry> {
      return entryOf(`${one(id)}/unschedule`, 'POST', {});
    },
    async reschedule(ids: readonly string[], target: ComposerScheduleTarget): Promise<RescheduleOutcome> {
      const { response, body } = await send(`${DRAFTS}/reschedule`, 'POST', { ids, ...target });
      if (response.ok) return { kind: 'rescheduled', entries: (body.entries ?? []) as ComposerEntry[] };
      const dst = dstOutcome(response, body);
      if (dst) return dst;
      throw failure(response, body);
    },
    async publishPreview(id: string): Promise<PublishPreview> {
      const { response, body } = await send(`${one(id)}/publish/preview`, 'POST', {});
      if (!response.ok) throw failure(response, body);
      return body as unknown as PublishPreview;
    },
    publish(id: string, previewId: string): Promise<ComposerEntry> {
      return entryOf(`${one(id)}/publish`, 'POST', { previewId });
    },
    publishRetry(id: string): Promise<ComposerEntry> {
      return entryOf(`${one(id)}/publish/retry`, 'POST', {});
    },
  };
}
