import { addTallies, computeSlopScore, tallyOutcomes } from './score';
import type {
  RoastRefusal,
  RoastMedia,
  RoastMockEvent,
  RoastOutcome,
  RoastPost,
  RoastProfile,
  RoastRunHandle,
  RoastTally,
  RoastWireVerdict,
} from './types';




const POLL_INTERVAL_MS = 2_000;
/** Stream reconnect attempts (each resumes with Last-Event-ID) before the poll fallback. */
const STREAM_ATTEMPTS = 3;

/** The create response's run identity (202). */
interface CreateResponse {
  runId: string;
  statusUrl: string;
  eventsUrl: string;
  providerMode: 'demo' | 'live';
}

/** The owner-facing snapshot (GET /:id) - only the fields the client reads. */
interface SnapshotResponse {
  providerMode: 'demo' | 'live';
  status: string;
  profile: WireProfile | null;
   
  failure?: { code?: unknown } | null;
  posts: WirePostRow[];
}

/** The reader-derived profile as it crosses the wire (the snapshot DTO's own projection). */
interface WireProfile {
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  profileUrl: string | null;
  bio: string | null;
  bioUrlEntities: Array<{ url: string; expandedUrl: string; displayUrl: string }> | null;
  verified: boolean | null;
  location: string | null;
  joinedAt: string | null;
  followers: number | null;
  following: number | null;
  postsCount: number | null;
}



interface WirePostRow {
  postId: string;
  status: 'pending' | 'done' | 'failed';
  

  verdict?: string;
  abstention?: string;
  text: string;
  permalink: string | null;
  createdAt: string | null;
  metrics: {
    replies: number | null;
    reposts: number | null;
    likes: number | null;
    views: number | null;
  } | null;
   
  media?: Array<{
    type: string;
    url: string | null;
    previewImageUrl: string | null;
    altText: string | null;
  }>;
   
  urlEntities?: Array<{ url: string; expandedUrl: string; displayUrl: string }> | null;
   
  quotedPost?: {
    id: string;
    text: string;
    authorHandle: string | null;
    authorName: string | null;
    url: string | null;
  } | null;
}

/**
 * Avatar placeholder for a profile the provider served without one: a neutral inline
 * shape, never another account's face and never a committed demo asset.
 */
const AVATAR_FALLBACK =
  "data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' fill='%23d8dbe0'/%3E%3C/svg%3E";

/**
 * X-style relative/absolute post time derived from the provider instant. A row without a
 * createdAt renders NO time rather than an invented one.
 */
function timeLabelOf(createdAt: string | null, now: number): string {
  if (createdAt === null) return '';
  const at = Date.parse(createdAt);
  if (!Number.isFinite(at)) return '';
  const elapsedMinutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (elapsedMinutes < 60) return `· ${elapsedMinutes}m`;
  if (elapsedMinutes < 24 * 60) return `· ${Math.floor(elapsedMinutes / 60)}h`;
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return `· ${date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  })}`;
}



export function joinedLabelOf(joinedAt: string | null): string | null {
  if (joinedAt === null) return null;
  const at = Date.parse(joinedAt);
  if (!Number.isFinite(at)) return null;
  return `Joined ${new Date(at).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}`;
}

function toRoastProfile(profile: NonNullable<SnapshotResponse['profile']>): RoastProfile {
  const metaLines = [profile.location, joinedLabelOf(profile.joinedAt)]
    .filter((line): line is string => line !== null && line !== '');
  return {
    name: profile.displayName ?? `@${profile.handle}`,
    handle: profile.handle,
    verified: profile.verified === true,
    bio: profile.bio ?? '',
     
    // the label is always the provider's own displayUrl (never a URL we composed).
    bioUrlEntities:
      profile.bioUrlEntities?.filter((entity) => /^https?:\/\//i.test(entity.expandedUrl)) ?? null,
    // The provider profile carries no separate bio link; the bio text stands alone.
    bioLink: null,
    profileUrl: profile.profileUrl,
    metaLines,
    following: profile.following ?? 0,
    followers: profile.followers ?? 0,
    postsCount: profile.postsCount === null ? '' : `${profile.postsCount.toLocaleString('en-US')} posts`,
    avatarUrl: profile.avatarUrl ?? AVATAR_FALLBACK,
     
    // profile without one keeps the same-height gradient block (geometry stays stable).
    coverUrl: profile.bannerUrl,
  };
}



function toRoastMedia(item: NonNullable<SnapshotResponse['posts'][number]['media']>[number]): RoastMedia | null {
  const alt = item.altText ?? '';
  if (item.type === 'photo') {
    const src = item.url ?? item.previewImageUrl;
    return src === null ? null : { kind: 'image', src, alt };
  }
  if (item.type === 'video' || item.type === 'animated_gif') {
    return { kind: 'video', previewSrc: item.previewImageUrl ?? item.url, alt };
  }
  return null;
}

function toRoastPost(row: SnapshotResponse['posts'][number], now: number): RoastPost {
   
  // carries no asset at all renders nothing, and a post with no media keeps the accepted
  // media-free card (the demo fixtures' placeholder geometry is a mock-seam shape only).
  let media: RoastMedia | undefined;
  for (const item of row.media ?? []) {
    const candidate = toRoastMedia(item);
    if (candidate !== null) {
      media = candidate;
      break;
    }
  }
  return {
    id: row.postId,
    text: row.text ?? '',
    timeLabel: timeLabelOf(row.createdAt ?? null, now),
    replies: row.metrics?.replies ?? 0,
    reposts: row.metrics?.reposts ?? 0,
    likes: row.metrics?.likes ?? 0,
    views: row.metrics?.views ?? 0,
    media,
    permalink: row.permalink ?? null,
     
    // through them; none carried means the body renders as authored.
    urlEntities: row.urlEntities ?? null,
     
    quotedPost: row.quotedPost ?? null,
    // `outcome` is the FIXTURE-assessed field of the mock seam: on this path every
    // verdict arrives as a runner event and the presentation reads that map, never this
     
    outcome: 'context',
  };
}

export interface ApiRunInput {
  handle: string;
  /** Set on the retry path: requeue THIS server run instead of creating a new one. */
  retryOf?: string;
  /** Verdicts already rendered for the retried run (id -> outcome); replays dedupe against them. */
  priorVerdicts?: Record<string, RoastOutcome>;
}

export interface ApiRunOptions {
  /** Called once the run id is known (create path) so the hook can address the run later. */
  onRunId?: (runId: string) => void;
   
  onProviderMode?: (mode: 'demo' | 'live') => void;
  

  onRetryAccepted?: () => void;
}



const WIRE_VERDICT_STAMPS: Record<string, RoastOutcome> = {
  ai_slop: 'slop',
  not_ai_slop: 'pass',
} satisfies Record<RoastWireVerdict, RoastOutcome>;

/** The stamp a wire verdict maps to, or null when it is not one of the two product outcomes. */
function outcomeOfWireVerdict(verdict: unknown): RoastOutcome | null {
  return typeof verdict === 'string' && Object.hasOwn(WIRE_VERDICT_STAMPS, verdict)
    ? WIRE_VERDICT_STAMPS[verdict] ?? null
    : null;
}



const RUN_ENDING_READER_FAILURES: Record<string, true> = {
  not_found: true,
  suspended: true,
  protected: true,
  timeline_unreadable: true,
};

export function readerFailureEndsRun(code: string | null): boolean {
  return code !== null && Object.hasOwn(RUN_ENDING_READER_FAILURES, code);
}

export function startApiRoastRun(
  input: ApiRunInput,
  emit: (event: RoastMockEvent) => void,
  opts: ApiRunOptions = {},
): RoastRunHandle {
  let cancelled = false;
  let finished = false;
  const controller = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  // Every emission funnels through here: after cancel (or any terminal event) the
  // engine is silent - a cancelled run never mutates the view.
  const send = (event: RoastMockEvent) => {
    if (cancelled || finished) return;
    if (event.type === 'completed' || event.type === 'partial' || event.type === 'failed' || event.type === 'cancelled') {
      finished = true;
    }
    emit(event);
  };

  const finish = () => {
    finished = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    controller.abort();
  };

  // Idempotent application state: seeded from prior verdicts on retry, so replayed
  // events (resume, retry, poll) never double-count.
  const priorVerdicts = input.priorVerdicts ?? {};
  const appliedPostIds = new Set<string>(Object.keys(priorVerdicts));
  const freshTally: RoastTally = { pass: 0, mixed: 0, slop: 0, context: 0, error: 0 };
  const priorTally = tallyOutcomes(Object.values(priorVerdicts));
  const priorAssessed = appliedPostIds.size;
  let freshAssessed = 0;

  let posts: RoastPost[] | null = null;
  let runId: string | null = null;
  let lastSeq = 0;
  let analysisStarted = false;
  

  let readerFailureCode: string | null = null;
  const noteReaderFailure = (failure: unknown) => {
    if (typeof failure !== 'object' || failure === null || !('code' in failure)) return;
    if (typeof failure.code === 'string') readerFailureCode = failure.code;
  };

  const applyOutcome = (postId: string, outcome: RoastOutcome) => {
    if (appliedPostIds.has(postId)) return;
    appliedPostIds.add(postId);
    freshTally[outcome] += 1;
    freshAssessed += 1;
    send({ type: 'post_assessed', id: postId, outcome });
  };

  const emitFinal = (status: string, refusal?: RoastRefusal) => {
    const finalTally = addTallies(priorTally, freshTally);
    const total = posts?.length ?? 0;
    const assessed = priorAssessed + freshAssessed;
    const score = computeSlopScore(finalTally);
    if (status === 'completed') send({ type: 'completed', tally: finalTally, score });
    else if (status === 'partial') send({ type: 'partial', tally: finalTally, score, assessed, total });
    else {
      send({
        type: 'failed',
        tally: finalTally,
        assessed,
        total,
        refusal,
        failure: readerFailureCode === null ? undefined : { code: readerFailureCode, handle: input.handle },
      });
    }
    finish();
  };

  const emitAnalysisStarted = () => {
    if (analysisStarted) return;
    analysisStarted = true;
    send({ type: 'analysis_started' });
  };

  

  const renderProfileAndFeed = (profile: WireProfile | null, rows: WirePostRow[]): void => {
    if (posts !== null || profile === null) return;
    const now = Date.now();
    posts = rows.map((row) => toRoastPost(row, now));
    send({ type: 'profile_loaded', profile: toRoastProfile(profile) });
    send({ type: 'posts_page_loaded', posts });
    emitAnalysisStarted();
  };

  

  const loadSnapshot = async (statusUrl: string): Promise<boolean> => {
    let res: Response;
    try {
      res = await fetch(statusUrl, { signal: controller.signal, cache: 'no-store' });
    } catch {
      return false;
    }
    if (cancelled || finished) return true;
    if (!res.ok) return false;
    let snapshot: SnapshotResponse;
    try {
      snapshot = (await res.json()) as SnapshotResponse;
    } catch {
      return false;
    }
    if (cancelled || finished) return true;
    opts.onProviderMode?.(snapshot.providerMode);
    noteReaderFailure(snapshot.failure);
    if (readerFailureEndsRun(readerFailureCode)) {
      emitFinal('failed');
      return true;
    }
    renderProfileAndFeed(snapshot.profile, snapshot.posts ?? []);
    for (const row of snapshot.posts) {
      if (row.status === 'done') {
         
        // unreadable one is dropped rather than promoted to a class the run never produced.
        const outcome = outcomeOfWireVerdict(row.verdict);
        if (outcome !== null) applyOutcome(row.postId, outcome);
      } else if (row.status === 'failed') {
        applyOutcome(row.postId, 'error');
      }
    }
    if (
      snapshot.status === 'completed'
      || snapshot.status === 'partial'
      || snapshot.status === 'failed'
    ) {
      emitFinal(snapshot.status);
    }
    return true;
  };

  /** Runner event -> mock-vocabulary events (the aligned reduction seam). */
  const handleRunnerEvent = (type: string, seq: number, data: Record<string, unknown>, statusUrl: string) => {
    if (seq > lastSeq) lastSeq = seq;
    if (type === 'reader.completed') {
       
      // header and the timeline render straight off it - no snapshot round-trip. A payload
      // without them (an event row written before this contract, e.g. an in-flight run whose
      // reader finished under the previous deploy) falls back to the snapshot.
      const profile = data.profile === undefined || data.profile === null ? null : (data.profile as WireProfile);
      noteReaderFailure(data.failure);
       
      // feed, no analysis step flashes before the terminal failure (UXR-3).
      if (readerFailureEndsRun(readerFailureCode)) {
        emitFinal('failed');
        return;
      }
      const rows = Array.isArray(data.posts) ? (data.posts as WirePostRow[]) : null;
      if (profile !== null && rows !== null) renderProfileAndFeed(profile, rows);
      else void loadSnapshot(statusUrl);
    } else if (type === 'post.completed' || type === 'post.failed') {
      const postId = typeof data.postId === 'string' ? data.postId : null;
      if (postId === null) return;
       
      // carries one of the two binary verdicts, and anything else is dropped instead of being
      // given a stamp the run never produced.
      const outcome = type === 'post.failed' ? 'error' : outcomeOfWireVerdict(data.verdict);
      if (outcome !== null) applyOutcome(postId, outcome);
    } else if (type === 'run.completed') {
      const status = typeof data.status === 'string' ? data.status : 'failed';
      // The terminal event folds the tally into the score, so the feed must be visible first.
      // The reader event already delivered it on the stream path; the snapshot is read only
      // when it did not (a resume that began after the reader event, a payload-less producer).
      if (posts === null) void loadSnapshot(statusUrl).then(() => emitFinal(status));
      else emitFinal(status);
    } else if (type === 'run.cancelled') {
      send({ type: 'cancelled' });
      finish();
    }
  };

  const parseStreamFrames = (
    chunk: string,
    buffer: { rest: string },
    onFrame: (type: string, seq: number, data: Record<string, unknown>) => 'terminal' | 'continue',
  ): 'terminal' | 'continue' => {
    buffer.rest += chunk;
    for (;;) {
      const separator = buffer.rest.indexOf('\n\n');
      if (separator === -1) return 'continue';
      const frame = buffer.rest.slice(0, separator);
      buffer.rest = buffer.rest.slice(separator + 2);
      const lines = frame.split('\n');
      const dataLine = lines.find((line) => line.startsWith('data: '));
      if (dataLine === undefined) continue; // heartbeat comment frame
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(dataLine.slice('data: '.length)) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = lines.find((line) => line.startsWith('event: '))?.slice('event: '.length) ?? '';
      const seq = Number(lines.find((line) => line.startsWith('id: '))?.slice('id: '.length));
      const outcome = onFrame(type, Number.isFinite(seq) ? seq : lastSeq + 1, data);
      if (outcome === 'terminal') return 'terminal';
    }
  };

  /** The documented polling fallback: derive progress from snapshot diffs. */
  const pollUntilTerminal = async (statusUrl: string): Promise<void> => {
    while (!cancelled && !finished) {
      const ok = await loadSnapshot(statusUrl);
      if (finished || cancelled) return;
      if (!ok) {
        // The snapshot became unreadable mid-run: honest terminal failure.
        emitFinal('failed');
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, POLL_INTERVAL_MS);
        timers.add(timer);
      });
    }
  };

  /** SSE loop: parse frames, resume with Last-Event-ID, then the poll fallback. */
  const openStream = async (eventsUrl: string, statusUrl: string): Promise<void> => {
    for (let attempt = 0; attempt < STREAM_ATTEMPTS; attempt += 1) {
      if (cancelled || finished) return;
      let res: Response;
      try {
        res = await fetch(eventsUrl, {
          signal: controller.signal,
          cache: 'no-store',
          headers: lastSeq > 0 ? { 'last-event-id': String(lastSeq) } : {},
        });
      } catch {
        break; // aborted or network gone
      }
      if (!res.ok || res.body === null) break; // -> polling fallback

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const buffer = { rest: '' };
      let terminalSeen = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const outcome = parseStreamFrames(decoder.decode(value, { stream: true }), buffer, (type, seq, data) => {
            handleRunnerEvent(type, seq, data, statusUrl);
            return type === 'run.completed' || type === 'run.cancelled' || finished ? 'terminal' : 'continue';
          });
          if (outcome === 'terminal') {
            terminalSeen = true;
            break;
          }
        }
      } catch {
        // Reader interrupted (abort or transport) - the attempt loop decides.
      }
      if (terminalSeen || cancelled || finished) return;
      // Stream ended without a terminal event (lifetime cap or transport cut):
      // reconnect with Last-Event-ID; after the bounded attempts, poll.
    }
    await pollUntilTerminal(statusUrl);
  };

  const run = async () => {
    let statusUrl: string;
    let eventsUrl: string;
    if (input.retryOf !== undefined) {
      runId = input.retryOf;
      statusUrl = `/api/post-audits/${runId}`;
      eventsUrl = `${statusUrl}/events`;
      let res: Response;
      try {
        res = await fetch(`${statusUrl}/retry`, { method: 'POST', signal: controller.signal });
      } catch {
        emitFinal('failed');
        return;
      }
      if (!res.ok) {
         
        // the surface can say so; a lost requeue race stays a plain honest failure. Either way
        // the retry control stays available for the state the snapshot actually reports.
        const error = res.status === 409
          ? await res.json().then((body: { error?: unknown }) => body.error, () => undefined)
          : undefined;
        emitFinal('failed', error === 'not_retryable' ? 'not_retryable' : undefined);
        return;
      }
      opts.onRetryAccepted?.();
    } else {
      let res: Response;
      try {
        res = await fetch('/api/post-audits', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
          body: JSON.stringify({ handle: input.handle }),
          signal: controller.signal,
        });
      } catch {
        emitFinal('failed');
        return;
      }
      if (!res.ok) {
         
        // can say when to come back (or that the audit is unavailable) instead of a generic failure.
        const error = res.status === 429
          ? await res.json().then((body: { error?: unknown }) => body.error, () => undefined)
          : undefined;
        emitFinal(
          'failed',
          error === 'daily_limit_reached' ? 'daily_limit'
            : error === 'monthly_limit_reached' ? 'monthly_limit'
              : error === 'live_cap_exhausted' ? 'unavailable'
                : undefined,
        );
        return;
      }
      let created: CreateResponse;
      try {
        created = (await res.json()) as CreateResponse;
      } catch {
        emitFinal('failed');
        return;
      }
      runId = created.runId;
      opts.onRunId?.(created.runId);
      opts.onProviderMode?.(created.providerMode);
      statusUrl = created.statusUrl;
      eventsUrl = created.eventsUrl;
    }

     
    // the run's own events carry them, so this path opens the stream immediately instead of
    // waiting for a snapshot round-trip. The snapshot stays the fallback (a stream that cannot
    // be established, a resume, a terminal event that precedes any feed).
    if (cancelled || finished) return;
    await openStream(eventsUrl, statusUrl);
  };

  void run();

  return {
    cancel() {
      if (cancelled || finished) return;
      cancelled = true;
      finish();
      // Stop the server run: no further operations start after this DELETE.
      if (runId !== null) {
        void fetch(`/api/post-audits/${runId}`, { method: 'DELETE' }).catch(() => {});
      }
      emit({ type: 'cancelled' });
    },
    get cancelled() {
      return cancelled;
    },
  };
}
