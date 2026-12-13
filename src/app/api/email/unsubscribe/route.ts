


import { optOutWorkspaceEmail } from '@/lib/agents/engagement';
import { renderEmailActionPage } from '@/lib/email/action-page';

export const runtime = 'nodejs';

const UNSUB_ACTION = (token: string) => `/api/email/unsubscribe?token=${encodeURIComponent(token)}`;
const RESUB_ACTION = (token: string) => `/api/email/resubscribe?token=${encodeURIComponent(token)}`;

function missingTokenPage(): Response {
  return renderEmailActionPage({
    title: 'Invalid link',
    body: 'This unsubscribe link is missing its token.',
    status: 400,
  });
}

/** GET is SAFE: render a confirmation page whose button POSTs the opt-out. Never mutates. */
export async function GET(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token');
  if (!token) return missingTokenPage();

  return renderEmailActionPage({
    title: 'Unsubscribe from reminders?',
    body: 'Confirm to stop receiving PostMine reminder emails. Important account emails (like a failed post) still come through.',
    button: {
      action: UNSUB_ACTION(token),
      label: 'Unsubscribe',
      variant: 'primary',
    },
    status: 200,
  });
}

/** POST performs the opt-out (confirmation button OR RFC 8058 one-click). */
export async function POST(request: Request): Promise<Response> {
  const token = new URL(request.url).searchParams.get('token');
  if (!token) return missingTokenPage();

  const ok = await optOutWorkspaceEmail(token);
  if (ok) {
    return renderEmailActionPage({
      title: 'You are unsubscribed',
      body: 'You will no longer receive PostMine reminder emails. Important account emails (like a failed post) still come through. Changed your mind?',
      button: {
        action: RESUB_ACTION(token),
        label: 'Resubscribe',
        variant: 'secondary',
      },
      status: 200,
    });
  }
  return renderEmailActionPage({
    title: 'Link expired',
    body: 'This unsubscribe link is no longer valid. If you keep getting reminders, reply to any email and we will help.',
    status: 200,
  });
}
