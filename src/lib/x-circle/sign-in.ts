/** Where sign-in from the X Circle page lands; the query names the source of the sign-up. */
export const X_CIRCLE_NEXT = '/en/dashboard?from=x-circle';

export const X_CIRCLE_LOGIN_PATH = `/en/login?next=${encodeURIComponent(X_CIRCLE_NEXT)}`;
