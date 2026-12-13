'use client';

import type { ConnectionView } from './connect-shared';

/**
 * The honest state of the X connection, in the order the product must report it:
 * an unreadable connection and an unproven grant are never presented as connected, and a
 * capability the server did not prove is never presented as granted.
 */
export type XConnectionState =
  | 'notConnected'
  | 'connected'
  | 'publishingUnavailable'
  | 'reconnectRequired'
  | 'connectionError';

export function xConnectionState(
  acc: ConnectionView | undefined,
  connectionError: boolean,
): XConnectionState {
  if (!acc) return connectionError ? 'connectionError' : 'notConnected';
  const view = acc.xConnection;
  // No projection, or a grant X never proved, proves nothing: X has to re-confirm the access.
  if (!view || view.grantedScopes === null) return 'reconnectRequired';
  if (acc.status !== 'ok') return 'reconnectRequired';
  if (!view.capabilities.publish) return 'publishingUnavailable';
  if (!(view.capabilities.identity && view.capabilities.read && view.capabilities.media
    && view.capabilities.offline)) {
    return 'reconnectRequired';
  }
  return 'connected';
}
