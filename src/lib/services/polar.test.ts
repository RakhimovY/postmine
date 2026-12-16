import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ResponseValidationError } from '@polar-sh/sdk/models/errors/responsevalidationerror.js';

vi.mock('server-only', () => ({}));

type SentRequest = { method: string; url: string; version: string | null; auth: string | null; body: unknown };

const sent: SentRequest[] = [];

/**
 * Offline network double: records each outgoing request and answers with an empty body.
 * The empty body is deliberate: only the outgoing request is asserted here. The SDK then rejects the
 * response as invalid, which is how each test confirms the request went out.
 */
function mockPolarNetwork(status: number) {
  vi.stubGlobal('fetch', vi.fn(async (req: Request) => {
    const text = req.method === 'GET' ? '' : await req.text();
    sent.push({
      method: req.method,
      url: req.url,
      version: req.headers.get('Polar-Version'),
      auth: req.headers.get('Authorization'),
      body: text ? JSON.parse(text) : undefined,
    });
    return new Response('{}', { status, headers: { 'content-type': 'application/json' } });
  }));
}

/** Runs one SDK call against the fake network and returns the error it ended with. */
async function callAndCaptureError(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(() => null, (error: unknown) => error);
}

const OWNER_ID = 'owner_fake_1';
const PRODUCT_ID = 'product_fake_pro_monthly';
const CHECKOUT_ID = 'checkout_fake_1';

describe('Polar client transport', () => {
  beforeAll(() => {
    vi.stubEnv('POLAR_ACCESS_TOKEN', 'polar_oat_fake_test');
    vi.stubEnv('NEXT_PUBLIC_POLAR_SERVER', 'sandbox');
  });

  afterEach(() => {
    sent.length = 0;
    vi.unstubAllGlobals();
  });

  it('pins the checkout create request to Polar-Version 2026-10 and sends the products array', async () => {
    mockPolarNetwork(201);
    const { createCheckoutUrl } = await import('./polar');

    const error = await callAndCaptureError(() => createCheckoutUrl({
      ownerId: OWNER_ID,
      productId: PRODUCT_ID,
      successUrl: 'https://example.test/success',
      netCents: 2000,
      attemptId: 'attempt_fake_1',
    }));

    expect(error).toBeInstanceOf(ResponseValidationError);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: 'POST',
      url: 'https://sandbox-api.polar.sh/v1/checkouts/',
      version: '2026-10',
      auth: 'Bearer polar_oat_fake_test',
    });
    expect(sent[0].body).toMatchObject({
      products: [PRODUCT_ID],
      external_customer_id: OWNER_ID,
      allow_trial: false,
      allow_discount_codes: false,
    });
  });

  it('pins a read request to Polar-Version 2026-10 as well', async () => {
    mockPolarNetwork(200);
    const { getPolarCheckout } = await import('./polar');

    const error = await callAndCaptureError(() => getPolarCheckout(CHECKOUT_ID));

    expect(error).toBeInstanceOf(ResponseValidationError);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: 'GET',
      url: `https://sandbox-api.polar.sh/v1/checkouts/${CHECKOUT_ID}`,
      version: '2026-10',
    });
  });
});
