


import { resubscribeWorkspaceEmail } from '@/lib/agents/engagement';
import { renderEmailActionPage } from '@/lib/email/action-page';

export const runtime = 'nodejs';

const RESUB_ACTION = (token: string) => `/api/email/resubscribe?token=${encodeURIComponent(token)}`;

function missingTokenPage(): Response {
  return renderEmailActionPage({
    title: 'Invalid link',
    body: 'This resubscribe link is missing its token.',
    status: 400,
  });
}

/** GET is SAFE: render a confirmation page whose button POSTs the resubscribe. Never mutates. */
export async function GET(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token');
  if (!token) return missingTokenPage();

  return renderEmailActionPage({
    title: 'Turn reminders back on?',
    body: 'Confirm to start receiving PostMine reminder emails again. We nudge only when something fresh is waiting.',
    button: {
      action: RESUB_ACTION(token),
      label: 'Resubscribe',
      variant: 'primary',
    },
    status: 200,
  });
}

/** POST performs the resubscribe (flip email_opt_out back to false). */
export async function POST(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token');
  if (!token) return missingTokenPage();

  const ok = await resubscribeWorkspaceEmail(token);
  if (ok) {
    return renderEmailActionPage({
      title: 'You are resubscribed',
      body: 'You will receive PostMine reminder emails again when something fresh is waiting. You can unsubscribe any time from the link in any reminder.',
      status: 200,
    });
  }

  return renderEmailActionPage({
    title: 'Link expired',
    body: 'This resubscribe link is no longer valid. Reply to any PostMine email and we will help.',
    status: 200,
  });
}
