import 'server-only';

import { FORWARD_INBOUND_TO } from '@/lib/config';
import { isSelfHostOriginPair } from '@/lib/csp';
import {
  FORWARD_INBOUND_FROM,
  forwardInboundEmail,
  verifyInboundWebhook,
  type ResendInboundLike,
} from '@/lib/services/resend';

/**
 * inbound-email.ts - support@postmine.tech inbound forwarding orchestration.
 *
 * Thin route shell (src/app/api/inbound/resend/route.ts) -> this module. ALL
 * SDK calls go through src/lib/services/resend.ts (§ 1.4); this layer only maps
 * webhook state to HTTP status codes, mirroring how billing-sync.ts sits behind
 * the Polar webhook route.
 *
 * Flow:
 *   external sender -> postmine.tech apex MX -> Resend Receiving
 *   -> Resend POSTs `email.received` to /api/inbound/resend
 *   -> verifyInboundWebhook() checks the svix signature
 *   -> forwardInboundEmail() re-sends the parsed MIME body to FORWARD_INBOUND_TO.
 *
 * Status-code semantics (tuned for Resend's Standard-Webhooks retries):
 *   - self-host -> 503 (the team inbox is unavailable on local installs).
 *   - secret / API key not configured -> 500 (fail loud, surfaces as red
 *     deliveries in the dashboard instead of silently dropped mail).
 *   - missing svix headers / missing email_id -> 400 (malformed, no retry).
 *   - bad signature -> 401 (never silently accept).
 *   - non email.received event -> 200 no-op (we only subscribe to that type;
 *     ignore others defensively without triggering retries).
 *   - forward error or throw -> 500 (Resend retries; duplicate sends are
 *     prevented by the deterministic POST /emails idempotency key).
 *   - success -> 200.
 */

export interface InboundHandlerResult {
  status: number;
  body: { ok: boolean; reason?: string; forwardedId?: string | null };
}

export interface InboundHandlerInput {
  rawBody: string;
  svixId: string | null;
  svixTimestamp: string | null;
  svixSignature: string | null;
  webhookSecret: string | undefined;
  /** Override the forward recipient(s). Defaults to FORWARD_INBOUND_TO. */
  forwardTo?: string | string[];
  /** Override the forward sender. Defaults to FORWARD_INBOUND_FROM. */
  forwardFrom?: string;
  /** Injectable Resend client (tests). Defaults to the env-built client. */
  client?: ResendInboundLike;
}

/**
 * Process a Resend inbound webhook request without a req/res dependency.
 */
export async function processInboundWebhook(
  input: InboundHandlerInput,
): Promise<InboundHandlerResult> {
  if (isSelfHostOriginPair()) {
    return { status: 503, body: { ok: false, reason: 'inbound-unavailable' } };
  }

  const {
    rawBody,
    svixId,
    svixTimestamp,
    svixSignature,
    webhookSecret,
    forwardTo = FORWARD_INBOUND_TO,
    forwardFrom = FORWARD_INBOUND_FROM,
    client,
  } = input;

  if (!webhookSecret) {
    console.error('[inbound/resend] RESEND_WEBHOOK_SECRET not set; refusing webhook');
    return { status: 500, body: { ok: false, reason: 'secret-not-configured' } };
  }

  if (!svixId || !svixTimestamp || !svixSignature) {
    return { status: 400, body: { ok: false, reason: 'missing-svix-headers' } };
  }

  const verified = verifyInboundWebhook(
    {
      payload: rawBody,
      headers: { id: svixId, timestamp: svixTimestamp, signature: svixSignature },
      webhookSecret,
    },
    client,
  );

  if (verified.status === 'no-client') {
    console.error('[inbound/resend] RESEND_API_KEY not set; cannot verify or forward');
    return { status: 500, body: { ok: false, reason: 'resend-not-configured' } };
  }
  if (verified.status === 'invalid') {
    return { status: 401, body: { ok: false, reason: 'invalid-signature' } };
  }

  const event = verified.event;
  if (event.type !== 'email.received') {
    // Only email.received is subscribed; ignore drift defensively (no retry).
    return { status: 200, body: { ok: true, reason: 'ignored-event-type' } };
  }

  const emailId = event.data.email_id;
  if (!emailId) {
    return { status: 400, body: { ok: false, reason: 'missing-email-id' } };
  }

  const forwarded = await forwardInboundEmail(
    { emailId, to: forwardTo, from: forwardFrom, spend: { feature: 'inbound_email', userId: null, workspaceId: null } },
    client,
  );

  switch (forwarded.status) {
    case 'ok':
      return { status: 200, body: { ok: true, forwardedId: forwarded.id } };
    case 'sdk-error':
      return { status: 500, body: { ok: false, reason: 'forward-error' } };
    case 'threw':
      return { status: 500, body: { ok: false, reason: 'forward-threw' } };
    case 'no-client':
      // Defensive: verify already passed with a client, so this is unreachable
      // in practice; map to 500 so a regression surfaces as a retry, not a drop.
      return { status: 500, body: { ok: false, reason: 'resend-not-configured' } };
  }
}
