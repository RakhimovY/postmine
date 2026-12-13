import { isSelfHostOriginPair } from '@/lib/csp';
import { PublishError } from '@/lib/platforms/types';

/** Self-host refuses both real and simulated sends, including the test adapter. */
export function isXSendDisabled(): boolean {
  return isSelfHostOriginPair();
}

export function assertXSendEnabled(): void {
  if (isXSendDisabled()) throw new PublishError('permanent', 'x_send_disabled', 'Sending to X is disabled.');
}

/** Prefix of every synthetic X id minted outside production. Real X ids are numeric. */
export const SIMULATED_X_ID_PREFIX = 'fake-';

export function mayCreateXContent(): boolean {
  return process.env.VERCEL_ENV === 'production' && !isXSendDisabled();
}

export function isSimulatedXPostId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(SIMULATED_X_ID_PREFIX);
}
