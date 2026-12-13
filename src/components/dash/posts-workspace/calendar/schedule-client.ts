'use client';




import {
  SCHEDULE_ERROR_CODES,
  SCHEDULE_ROUTES,
  type AttentionResponse,
  type CalendarResponse,
  type ConfirmScheduleRequest,
  type PlanActionRequest,
  type PlanResponse,
  type PreviewResponse,
  type ReadAttentionQuery,
  type ReadCalendarQuery,
  type SchedulePreviewRequest,
  type ScheduleErrorCode,
  type ScheduleErrorResult,
} from './schedule-contract';

/**
 * `unavailable` is deliberately NOT one of the frozen error codes: a request that never reached the
 * server, or whose response was lost, has no server verdict at all. Reporting it as
 * `OUTCOME_UNKNOWN` would claim something about the EXTERNAL X outcome that nobody observed.
 */
export type ScheduleOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; error: ScheduleErrorResult }
  | { kind: 'unavailable' };

export type ScheduleClient = {
  readCalendar(query: ReadCalendarQuery): Promise<ScheduleOutcome<CalendarResponse>>;
  readAttention(query: ReadAttentionQuery): Promise<ScheduleOutcome<AttentionResponse>>;
  preview(request: SchedulePreviewRequest): Promise<ScheduleOutcome<PreviewResponse>>;
  confirm(request: ConfirmScheduleRequest): Promise<ScheduleOutcome<PlanResponse>>;
  act(request: PlanActionRequest): Promise<ScheduleOutcome<PlanResponse>>;
};

export function createScheduleClient(fetchImpl: typeof fetch = fetch): ScheduleClient {
  const settle = async <T>(started: Promise<Response>): Promise<ScheduleOutcome<T>> => {
    let response: Response;
    try {
      response = await started;
    } catch {
      return { kind: 'unavailable' };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // A body-less or truncated response carries no server verdict either way.
      return { kind: 'unavailable' };
    }
    if (response.ok) return { kind: 'ok', value: body as T };
    const code = (body as { code?: unknown } | null)?.code;
    return typeof code === 'string' && (SCHEDULE_ERROR_CODES as readonly string[]).includes(code)
      ? { kind: 'error', error: body as ScheduleErrorResult & { code: ScheduleErrorCode } }
      : { kind: 'unavailable' };
  };

  const post = <T>(path: string, payload: object): Promise<ScheduleOutcome<T>> => settle<T>(fetchImpl(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }));

  const get = <T>(path: string, query: Record<string, string | number | undefined>): Promise<ScheduleOutcome<T>> => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, String(value));
    }
    return settle<T>(fetchImpl(`${path}?${search.toString()}`));
  };

  return {
    readCalendar: (query) => get<CalendarResponse>(SCHEDULE_ROUTES.schedule, { ...query }),
    readAttention: (query) => get<AttentionResponse>(SCHEDULE_ROUTES.attention, { ...query }),
    preview: (request) => post<PreviewResponse>(SCHEDULE_ROUTES.preview, request),
    confirm: (request) => post<PlanResponse>(SCHEDULE_ROUTES.schedule, request),
    act: (request) => post<PlanResponse>(SCHEDULE_ROUTES.actions, request),
  };
}
