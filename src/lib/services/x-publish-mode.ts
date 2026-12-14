import 'server-only';
import { isSelfHostOriginPair } from '@/lib/csp';
import { PublishError } from '@/lib/platforms/types';

/** Local Compose can send for real or refuse, never simulate a receipt. */
export function isXSendDisabled(): boolean {
  return isSelfHostOriginPair() && (
    process.env.NODE_ENV !== 'production' || process.env.VERCEL_ENV !== undefined ||
    process.env.VERCEL !== undefined || process.env.ADAPTERS_FAKE === '1' ||
    process.env.SELFHOST_X_PUBLISH_ENABLED !== '1' ||
    !process.env.X_CLIENT_ID?.trim() || !process.env.X_CLIENT_SECRET?.trim()
  );
}

export const X_SEND_REMEDY = 'Ask the operator to configure the local X app, run pnpm selfhost:configure publish and restart with pnpm selfhost:up.';

export function assertXSendEnabled(): void {
  if (isXSendDisabled()) throw new PublishError('permanent', 'x_send_disabled', X_SEND_REMEDY);
}

/** Prefix of every synthetic X id minted outside production. Real X ids are numeric. */
export const SIMULATED_X_ID_PREFIX = 'fake-';

export function mayCreateXContent(): boolean {
  return isSelfHostOriginPair() ? !isXSendDisabled() : process.env.VERCEL_ENV === 'production';
}

export function isSimulatedXPostId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(SIMULATED_X_ID_PREFIX);
}
