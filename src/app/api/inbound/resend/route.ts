/**
 * POST /api/inbound/resend
 *
 * Thin shell over src/lib/inbound-email.ts - ALL forwarding logic lives there,
 * all Resend SDK calls live in src/lib/services/resend.ts (§ 1.4).
 *
 * Receives Resend `email.received` events for support@postmine.tech, downloads
 * the stored raw MIME message, and forwards it to FORWARD_INBOUND_TO through an
 * idempotent `emails.send(...)`. We must read text() (not json()) because Resend
 * signs the raw bytes; verify() needs exactly what was signed, so the route is
 * force-dynamic to skip any body caching.
 *
 * Endpoint URL (registered in the Resend dashboard by the orchestrator):
 *   https://postmine.tech/api/inbound/resend
 * Required env:
 *   RESEND_API_KEY         (transactional sender, already used by resend.ts)
 *   RESEND_WEBHOOK_SECRET  (svix secret; registered with the webhook)
 */

import type { NextRequest } from 'next/server';

import { processInboundWebhook } from '@/lib/inbound-email';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<Response> {
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch (err) {
    console.error(
      `[inbound/resend] failed to read body: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return Response.json({ ok: false, reason: 'body-read-failed' }, { status: 400 });
  }

  const result = await processInboundWebhook({
    rawBody,
    svixId: request.headers.get('svix-id'),
    svixTimestamp: request.headers.get('svix-timestamp'),
    svixSignature: request.headers.get('svix-signature'),
    webhookSecret: process.env.RESEND_WEBHOOK_SECRET,
  });

  return Response.json(result.body, { status: result.status });
}
