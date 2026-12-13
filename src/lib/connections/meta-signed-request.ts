

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SignedRequestPayload {
  /** The Threads user id that triggered the callback. Always normalised to a string. */
  user_id: string;
  algorithm?: string;
  issued_at?: number;
  [key: string]: unknown;
}
/** Thrown on any malformed / unverifiable signed_request. Callers map this to a 400. */
export class SignedRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignedRequestError';
  }
}

/**
 * Parse + verify a Meta `signed_request`. Returns the decoded payload (with user_id) on
 * success; throws SignedRequestError otherwise.
 *
 * @param signedRequest the raw `signed_request` form field value
 * @param appSecret     the signing secret (Threads = THREADS_APP_SECRET)
 */
export function parseSignedRequest(
  signedRequest: string | null | undefined,
  appSecret: string,
): SignedRequestPayload {
  if (!appSecret) {
    throw new SignedRequestError('app secret is not configured');
  }
  if (!signedRequest || typeof signedRequest !== 'string') {
    throw new SignedRequestError('missing signed_request');
  }

  const dot = signedRequest.indexOf('.');
  if (dot <= 0 || dot === signedRequest.length - 1) {
    throw new SignedRequestError('malformed signed_request (expected "sig.payload")');
  }

  const encodedSig = signedRequest.slice(0, dot);
  const encodedPayload = signedRequest.slice(dot + 1);

  // Decode the provided signature (base64url -> raw bytes).
  const providedSig = Buffer.from(encodedSig, 'base64url');
  if (providedSig.length === 0) {
    throw new SignedRequestError('empty / invalid signature');
  }

  // Recompute HMAC-SHA256 over the RAW encoded-payload string (the bytes after the dot,
  // exactly as received) keyed with the app secret.
  const expectedSig = createHmac('sha256', appSecret).update(encodedPayload).digest();

  // Constant-time compare. Length guard first: timingSafeEqual throws on length mismatch,
  // and an attacker-controlled signature can be any length.
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    throw new SignedRequestError('signature mismatch');
  }

  // Signature verified - now decode + parse the payload.
  let payload: SignedRequestPayload;
  try {
    const json = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    payload = JSON.parse(json) as SignedRequestPayload;
  } catch {
    throw new SignedRequestError('payload is not valid base64url JSON');
  }

  // Meta always sets algorithm: "HMAC-SHA256". Reject anything else (defence in depth).
  if (payload.algorithm && String(payload.algorithm).toUpperCase() !== 'HMAC-SHA256') {
    throw new SignedRequestError(`unexpected algorithm: ${payload.algorithm}`);
  }

  const userId = payload.user_id;
  if (userId === undefined || userId === null || String(userId).length === 0) {
    throw new SignedRequestError('payload is missing user_id');
  }
  // Normalise to a string (Meta sends a string, but be defensive against numeric ids).
  payload.user_id = String(userId);

  return payload;
}
