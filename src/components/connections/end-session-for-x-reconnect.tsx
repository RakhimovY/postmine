'use client';

import { useEffect } from 'react';

/** The existing sign-out route, with the notice that tells login why the session ended. */
export const X_RECONNECT_SIGN_OUT_ACTION = '/api/auth/sign-out?notice=x_reconnect';

/**
 * Ends the PostMine session through the existing POST sign-out route (cookies are cleared there)
 * and lands on login with the reconnect notice. Mounting it is the client reaction to a
 * reconnect-required X grant: the surface renders no reconnect link of its own.
 */
export function EndSessionForXReconnect() {
  useEffect(() => {
    const form = document.createElement('form');
    form.method = 'post';
    form.action = X_RECONNECT_SIGN_OUT_ACTION;
    document.body.append(form);
    form.submit();
  }, []);
  return null;
}
