


import { randomUUID } from 'node:crypto';

import { Webhook } from 'standardwebhooks';
import { Webhooks } from '@polar-sh/nextjs';
import { after, NextRequest } from 'next/server';

import { applyEvent } from '@/lib/billing-sync';
import { ensureBillingCatalog, readBillingCatalog, classifyCatalogProduct } from '@/lib/billing-catalog';
import { createAdminSupabase } from '@/lib/services/supabase';
import { trackServer } from '@/lib/analytics-server';
import { hasEffectiveAccessForUser } from '@/lib/billing';
import { afterTask } from '@/lib/telemetry/after-task';
import { logError } from '@/lib/log';
import {
  shouldGenerateOnPay,
  triggerCompetitorAnalysisForUser,
} from '@/lib/projects/competitor-status';

export const runtime = 'nodejs';
// The on-pay competitor_analysis pre-warm (after()) scrapes ~10 rivals + one LLM pass.
export const maxDuration = 300;

/**
 * Attribute billing events to the resolved permanent owner. Only an admitted paid
 * create/update receipt is an upgrade conversion; subscription status is not payment.
 * Analytics consent remains owned by trackServer.
 */
async function trackBillingEvent(
  type: string,
  data: Record<string, unknown>,
  userId: string,
  previousStatus: string | null | undefined,
): Promise<void> {
  const status = typeof data.status === 'string' ? data.status : 'unknown';

  const product = data.product;
  const rawProductId =
    (typeof data.productId === 'string' && data.productId) ||
    (typeof data.product_id === 'string' && data.product_id) ||
    (typeof product === 'object' && product !== null && 'id' in product && typeof product.id === 'string' && product.id) ||
    '';
  await ensureBillingCatalog();
  const plan = classifyCatalogProduct(await readBillingCatalog(createAdminSupabase()), rawProductId)?.tier ?? 'unknown';

  switch (type) {
    case 'order.paid':
      if (data.billingReason === 'subscription_create' || data.billingReason === 'subscription_update') {
        void trackServer('upgrade', { userId, props: { plan, status: 'paid' } });
      }
      break;
    case 'subscription.revoked':
      void trackServer('subscription_revoked', { userId, props: { plan } });
      break;
    case 'subscription.canceled':
      void trackServer('subscription_canceled', { userId, props: { plan } });
      break;
    case 'subscription.created':
    case 'subscription.updated':
    case 'subscription.active':
    case 'subscription.past_due':
      // Once per trial: only the transition into `trialing` (later updates within it stay silent).
      if (status === 'trialing' && previousStatus !== 'trialing') {
        void trackServer('trial_started', { userId, props: { plan } });
      }
      break;
    default:
      break;
  }
}

export async function POST(request: NextRequest): Promise<Response> {
  const webhookSecret = process.env.POLAR_WEBHOOK_SECRET?.trim();
  if (!webhookSecret) {
    console.error('[polar-webhook] POLAR_WEBHOOK_SECRET is not set - rejecting');
    return Response.json({ error: 'webhook_not_configured' }, { status: 500 });
  }

  const eventId = request.headers.get('webhook-id')?.trim() || randomUUID();
  const body = await request.text();
  const headers = {
    'webhook-id': request.headers.get('webhook-id') ?? '',
    'webhook-timestamp': request.headers.get('webhook-timestamp') ?? '',
    'webhook-signature': request.headers.get('webhook-signature') ?? '',
  };

  // Polar's original HMAC key (UTF-8 bytes of the full secret) and the Standard Webhooks key
  // (base64-decode of the remainder after whsec_). Webhooks() verifies with the first one only.
  const legacyKey = new Webhook(Buffer.from(webhookSecret, 'utf8').toString('base64'));
  const keys = webhookSecret.startsWith('whsec_') ? [legacyKey, new Webhook(webhookSecret)] : [legacyKey];
  const authenticated = keys.some((key) => {
    try {
      key.verify(body, headers);
      return true;
    } catch {
      return false;
    }
  });
  if (!authenticated) {
    return Response.json({ received: false }, { status: 403 });
  }

  // Authenticated above: re-sign the same message with the legacy key so Webhooks() verifies and
  // parses it exactly as before. dispatched tells a parse failure (before onPayload) from an applyEvent throw.
  let dispatched = false;
  const handler = Webhooks({
    webhookSecret,
    onPayload: async (payload) => {
      dispatched = true;
      // Webhooks has authenticated and schema-parsed this SDK model already.
      const data: Record<string, unknown> = payload.data;
      const result = await applyEvent({
        id: eventId,
        type: payload.type,
        data,
      });

      if (!result.applied) {
        console.warn(
          `[polar-webhook] event ${eventId} (${payload.type}) not applied: ${result.reason}`,
        );
        return;
      }

      // Applied subscription lifecycle event -> funnel analytics (no PII),
       
      // applied; guard defensively so a missing id never throws into the handler.
      if (result.userId) {
        await trackBillingEvent(
          payload.type,
          data,
          result.userId,
          result.previousStatus,
        );

        // Pre-warm only a currently funded account, including sealed legacy access.
        // A subscription projection or an old paid receipt cannot authorize provider work.
        const status = typeof data.status === 'string' ? data.status : '';
        // A one-time top-up is a purchase, not a subscription: it schedules no competitor prewarm.
        if ((payload.type === 'order.paid' && data.billingReason !== 'purchase') || shouldGenerateOnPay(payload.type, status)) {
          const userId = result.userId;
          after(afterTask('polar-webhook', 'competitor_prewarm_failed', async () => {
            if (!await hasEffectiveAccessForUser(userId)) return;
            await triggerCompetitorAnalysisForUser(userId);
          }));
        }
      }
    },
  });
  const signed = new NextRequest(request.url, {
    method: 'POST',
    headers: {
      ...headers,
      'webhook-signature': legacyKey.sign(headers['webhook-id'], new Date(Number(headers['webhook-timestamp']) * 1000), body),
    },
    body,
  });
  try {
    return await handler(signed);
  } catch (error) {
    if (dispatched) throw error;
    // Authenticated body, so it is JSON carrying the event type (named cast: verify() parsed it).
    const verifiedBody = JSON.parse(body) as { type?: unknown };
    logError('billing-sync', 'webhook_parse_failed', error, { type: verifiedBody.type, event: eventId });
    return Response.json({ error: 'webhook_parse_failed' }, { status: 500 });
  }
}
