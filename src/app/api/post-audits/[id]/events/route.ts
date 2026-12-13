


import { after } from 'next/server';

import { POST_AUDIT_RUN_DEFAULTS } from '@/lib/post-audit-runs/defaults';
import { defaultPostAuditDeps } from '@/lib/post-audit-runs/deps';
import { resolvePostAuditProviderMode, unavailableResponse } from '@/lib/post-audit-runs/mode';
import { readGuestOwner } from '@/lib/post-audit-runs/guest';
import { driveRunIfClaimable } from '@/lib/post-audit-runs/recover';
import { getAttemptStartSeq, getEventsAfter, getRunForOwner } from '@/lib/post-audit-runs/store';
import { bigintOf, isTerminalRunStatus, isValidRunId } from '@/lib/post-audit-runs/types';
import type { PostAuditEventRow } from '@/lib/post-audit-runs/types';
import { createAdminSupabase } from '@/lib/services/supabase';
import { afterTask } from '@/lib/telemetry/after-task';

export const runtime = 'nodejs';
export const maxDuration = 300;

function notFound(): Response {
  return Response.json({ error: 'not_found' }, { status: 404 });
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const mode = resolvePostAuditProviderMode();
  if (mode === 'off') return unavailableResponse();
  const { id } = await params;
  if (!isValidRunId(id)) return notFound();
  const owner = readGuestOwner(request);
  if (owner === null) return notFound();

  const admin = createAdminSupabase();
  const run = await getRunForOwner(admin, id, owner);
  if (run === null) return notFound();

  const lastEventId = request.headers.get('last-event-id');
  const parsed = lastEventId !== null ? Number(lastEventId) : NaN;
  const requested = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  let cursor = Math.max(requested, (await getAttemptStartSeq(admin, id)) - 1);

  const deps = defaultPostAuditDeps();
  const startedAt = Date.now();
  let lastWriteAt = startedAt;
  /** The observer kick in flight, if any: at most one per stream. */
  let kick: Promise<void> | null = null;
  // Runs once the response has finished: a kick that outlives the stream (lifetime cap, the
  // client went away) still settles inside this invocation instead of being frozen mid-wave.
  after(afterTask('post-audit-events', 'kick_failed', async () => {
    await kick;
  }));

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      let closed = request.signal.aborted;
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
          lastWriteAt = Date.now();
        } catch {
          closed = true;
        }
      };

      try {
        while (!closed) {
          const tickStartedAt = Date.now();
           
          // this tick kicks anything.
          const events = (await getEventsAfter(admin, id, cursor)) as PostAuditEventRow[];
          let freshRun = run;
          for (const event of events) {
            const seq = bigintOf(event.seq);
            const data = JSON.stringify({ ...event.payload, providerMode: mode });
            send(`id: ${seq}\nevent: ${event.type}\ndata: ${data}\n\n`);
            cursor = seq;
          }
          if (events.length > 0) {
            freshRun = (await getRunForOwner(admin, id, owner)) ?? run;
          }

          if (isTerminalRunStatus(freshRun.status)) break;
          const remainingMs = startedAt + POST_AUDIT_RUN_DEFAULTS.streamMaxMs - Date.now();
          if (remainingMs <= 0) break;

          // Observer kick (trigger A), NOT awaited: the loop keeps flushing while it drives.
          if (kick === null) {
            kick = driveRunIfClaimable(deps, id, { invocationBudgetMs: remainingMs })
              // A failed kick never breaks the stream; the next tick may kick again.
              .then(() => undefined, () => undefined)
              .finally(() => {
                kick = null;
              });
          }

          // Two ticks of margin: the next write is due within one tick, and that tick's own
          // events read may run long - neither may push the silence past `heartbeatMs`.
          if (
            Date.now() - lastWriteAt >=
            POST_AUDIT_RUN_DEFAULTS.heartbeatMs - 2 * POST_AUDIT_RUN_DEFAULTS.pollIntervalMs
          ) {
            send(': hb\n\n');
          }
          await sleep(Math.max(0, tickStartedAt + POST_AUDIT_RUN_DEFAULTS.pollIntervalMs - Date.now()));
          closed = closed || request.signal.aborted;
        }
      } finally {
        try {
          controller.close();
        } catch {
          // The client went away first - nothing to release.
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  });
}
