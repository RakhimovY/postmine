/**
 * resend.ts - server-only Resend email service (spec § 11).
 *
 * HARD RULE (§ 1.4 / spec § 2): every external integration lives in its own
 * file under src/lib/services/ with a narrow interface. This is the ONLY place
 * the Resend SDK is touched.
 *
 * sendEmail() sends from the verified PostMine sender. When RESEND_API_KEY is
 * unset (local dev / CI without secrets) it console.warns and returns
 * { skipped: true } instead of throwing, so the publish + cron paths stay green
 * locally without a live Resend account.
 *
 * The client is injectable for tests (pass a fake with a matching
 * emails.send shape) so we never hit the network in the suite.
 */

import 'server-only';
import { Resend, type WebhookEventPayload } from 'resend';
import type { SpendAttribution } from '@/lib/spend/features';
import { spendCall } from '@/lib/spend/request';
import PostalMime from 'postal-mime';
import { isReservedAuthEmail } from '@/lib/auth/reserved-email';
import { logError } from '@/lib/log';

export const FROM_ADDRESS = 'PostMine <notify@postmine.tech>';

/**
 * Verified sender identity stamped on forwarded inbound support mail.
 * The raw message content is otherwise preserved by the MIME passthrough.
 */
export const FORWARD_INBOUND_FROM = 'PostMine Support <support@postmine.tech>';

/** Re-exported so the orchestration layer types events without importing the SDK. */
export type { WebhookEventPayload };

export interface SendEmailArgs {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /**
   * Custom SMTP headers to attach (Resend `headers` field, an object of name -> value; verified at
   * resend.com/docs/api-reference/emails/send-email, 2026-07-01). The nudge send uses this to carry
   * the RFC 8058 List-Unsubscribe / List-Unsubscribe-Post one-click headers.
   */
  headers?: Record<string, string>;
  

  idempotencyKey?: string;
  /** Who the send is attributed to: the email's user when it concerns one, else null. */
  spend: SpendAttribution;
}

export type SendEmailResult = { skipped: true } | { skipped: false; id: string | null };

/**
 * Minimal shape we depend on from the Resend SDK. Lets tests inject a fake
 * without constructing a real Resend instance (which needs an API key).
 */
export interface ResendLike {
  emails: {
    send(payload: {
      from: string;
      to: string;
      subject: string;
      text: string;
      html?: string;
      headers?: Record<string, string>;
    }, options?: { idempotencyKey: string }): Promise<{ data: { id: string } | null; error: { message: string } | null }>;
  };
}

let cachedClient: ResendLike | null = null;

function defaultClient(): ResendLike | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  if (!cachedClient) {
    cachedClient = new Resend(key) as unknown as ResendLike;
  }
  return cachedClient;
}

/**
 * Send a transactional email from the PostMine sender.
 *
 * @param args.to       recipient address
 * @param args.subject  subject line (already localized by the caller)
 * @param args.text     plain-text body (always present, branded minimal copy)
 * @param args.html     optional html body
 * @param client        injectable Resend-like client (tests). When omitted,
 *                       the default client is built from RESEND_API_KEY.
 */
export async function sendEmail(
  args: SendEmailArgs,
  client?: ResendLike,
): Promise<SendEmailResult> {
  // The custom GitHub provider uses this RFC 2606-reserved domain when GitHub exposes no email.
  // Keep the invariant at the one outbound application-mail boundary so transactional, digest,
  // and re-engagement callers cannot accidentally turn the Auth compatibility claim into delivery.
  if (isReservedAuthEmail(args.to)) {
    return { skipped: true };
  }

  const resend = client ?? defaultClient();

  if (!resend) {
    console.warn('resend: RESEND_API_KEY unset - skipping email');
    return { skipped: true };
  }

  const { data, error } = await spendCall(
    { provider: 'resend', operation: 'send', attribution: args.spend, unitKind: 'email' },
    () => resend.emails.send({
      from: FROM_ADDRESS,
      to: args.to,
      subject: args.subject,
      text: args.text,
      html: args.html,
      ...(args.headers ? { headers: args.headers } : {}),
    }, ...(args.idempotencyKey ? [{ idempotencyKey: args.idempotencyKey }] : [])),
    (result) => (result.error ? 'failed' : 'ok'),
  );

  if (error) {
    throw new Error(`resend: send failed: ${error.message}`);
  }

  return { skipped: false, id: data?.id ?? null };
}

// ---------------------------------------------------------------------------
// Inbound webhook (Resend Receiving) - support@postmine.tech auto-forward.
//
// Same § 1.4 rule: the inbound webhook touches receiving.get + emails.send,
// so they are wrapped here and nowhere else. The orchestration in
// src/lib/inbound-email.ts depends only on these narrow functions and never
// sees a Resend instance.
// ---------------------------------------------------------------------------

/**
 * The svix headers Resend signs each inbound delivery with. Resend's verify()
 * takes these under a `headers` object (id / timestamp / signature).
 */
export interface InboundSvixHeaders {
  id: string;
  timestamp: string;
  signature: string;
}

type InboundSdkResponse<T> = {
  data: T | null;
  error: { message: string } | null;
};

type InboundSendAttachment = {
  filename?: string;
  content: string;
  contentType: string;
  contentId?: string;
};

/**
 * Narrow slice of the Resend SDK the inbound path needs. Lets tests inject a
 * fake without an API key (mirrors the SendEmailArgs `client?` seam above).
 */
export interface ResendInboundLike {
  webhooks: {
    verify(payload: {
      payload: string;
      headers: InboundSvixHeaders;
      webhookSecret: string;
    }): WebhookEventPayload;
  };
  emails: {
    receiving: {
      get(emailId: string): Promise<
        InboundSdkResponse<{
          subject: string;
          raw?: { download_url: string } | null;
        }>
      >;
    };
    send(
      payload: {
        from: string;
        to: string | string[];
        subject: string;
        text?: string;
        html?: string;
        attachments?: InboundSendAttachment[];
      },
      options: { idempotencyKey: string },
    ): Promise<InboundSdkResponse<{ id: string }>>;
  };
}

let cachedInboundClient: ResendInboundLike | null = null;

/** Build (and cache) an inbound client from RESEND_API_KEY, or null if unset. */
function defaultInboundClient(): ResendInboundLike | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  if (!cachedInboundClient) {
    cachedInboundClient = new Resend(key) as unknown as ResendInboundLike;
  }
  return cachedInboundClient;
}

export type VerifyInboundResult =
  | { status: 'ok'; event: WebhookEventPayload }
  | { status: 'invalid' }
  | { status: 'no-client' };

/**
 * Verify a Resend inbound webhook signature (svix under the hood).
 *
 * @returns `no-client` when RESEND_API_KEY is unset (cannot verify),
 *          `invalid` when the signature does not match (caller -> 401),
 *          `ok` with the typed event on success.
 */
export function verifyInboundWebhook(
  args: { payload: string; headers: InboundSvixHeaders; webhookSecret: string },
  client?: ResendInboundLike,
): VerifyInboundResult {
  const resend = client ?? defaultInboundClient();
  if (!resend) return { status: 'no-client' };

  try {
    const event = resend.webhooks.verify({
      payload: args.payload,
      headers: args.headers,
      webhookSecret: args.webhookSecret,
    });
    return { status: 'ok', event };
  } catch (err) {
    console.warn(
      `resend: inbound signature verification failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return { status: 'invalid' };
  }
}

export type ForwardInboundResult =
  | { status: 'ok'; id: string | null }
  | { status: 'sdk-error' } // get/send resolved with an error field
  | { status: 'threw' } // fetch/parse/send threw - Resend should retry
  | { status: 'no-client' };

/**
 * Forward a received email by id to `to`, re-stamped From `from`. The raw MIME
 * body is parsed exactly as Resend's passthrough implementation does, then sent
 * through the public API with a stable idempotency key for safe webhook retries.
 *
 * @returns `no-client` when unset, `sdk-error` when get/download/send fails
 *          without throwing, `threw` when any transport or parse step throws,
 *          `ok` with the forwarded id on success.
 */
export async function forwardInboundEmail(
  args: { emailId: string; to: string | string[]; from: string; spend: SpendAttribution },
  client?: ResendInboundLike,
): Promise<ForwardInboundResult> {
  const resend = client ?? defaultInboundClient();
  if (!resend) return { status: 'no-client' };

  try {
    const emailResponse = await spendCall(
      { provider: 'resend', operation: 'receiving_get', attribution: args.spend, unitKind: 'request' },
      () => resend.emails.receiving.get(args.emailId),
      (result) => (result.error ? 'failed' : 'ok'),
    );
    if (emailResponse.error || !emailResponse.data) {
      logError(
        'inbound/resend',
        'lookup_failed',
        emailResponse.error?.message ?? 'missing response data',
        { emailId: args.emailId },
      );
      return { status: 'sdk-error' };
    }

    const rawUrl = emailResponse.data.raw?.download_url;
    if (!rawUrl) {
      logError('inbound/resend', 'raw_unavailable', 'Raw email content is not available', {
        emailId: args.emailId,
      });
      return { status: 'sdk-error' };
    }

    const rawResponse = await fetch(rawUrl);
    if (!rawResponse.ok) {
      logError('inbound/resend', 'raw_download_failed', `HTTP ${rawResponse.status}`, {
        emailId: args.emailId,
      });
      return { status: 'sdk-error' };
    }

    const rawEmailContent = await rawResponse.text();
    const parsed = await PostalMime.parse(rawEmailContent, { attachmentEncoding: 'base64' });
    const attachments = parsed.attachments.map((attachment) => {
      const contentId = attachment.contentId
        ? attachment.contentId.replace(/^<|>$/g, '')
        : undefined;
      return {
        filename: attachment.filename ?? undefined,
        content: attachment.content.toString(),
        contentType: attachment.mimeType,
        contentId: contentId || undefined,
      };
    });

    const subject = emailResponse.data.subject || '(no subject)';
    const { data, error } = await spendCall(
      { provider: 'resend', operation: 'forward', attribution: args.spend, unitKind: 'email' },
      () => resend.emails.send(
        {
          from: args.from,
          to: args.to,
          subject,
          text: parsed.text || undefined,
          html: parsed.html || undefined,
          attachments: attachments.length > 0 ? attachments : undefined,
        },
        { idempotencyKey: `inbound-forward/${args.emailId}` },
      ),
      (result) => (result.error ? 'failed' : 'ok'),
    );
    if (error) {
      logError('inbound/resend', 'send_failed', error.message, { emailId: args.emailId });
      return { status: 'sdk-error' };
    }
    return { status: 'ok', id: data?.id ?? null };
  } catch (err) {
    logError('inbound/resend', 'forward_threw', err, { emailId: args.emailId });
    return { status: 'threw' };
  }
}

/**
 * Test seam: reset the cached inbound client between tests so a leaked
 * injected client never bleeds across cases.
 */

