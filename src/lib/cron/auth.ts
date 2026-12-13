


/**
 * Returns a Response to short-circuit with (500 / 401) when the request is not
 * an authorized cron call, or null when it is authorized.
 */
export function cronAuth(request: Request): Response | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    // Fail loud: an unset secret is a deploy misconfiguration, not "open access".
    return Response.json({ error: 'CRON_SECRET not configured' }, { status: 500 });
  }

  if (request.headers.get('authorization') !== `Bearer ${secret}`) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  return null;
}
