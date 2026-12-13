/**
 * email/action-page.ts - the shared English confirmation page for email opt-out routes.
 *
 * Both /api/email/unsubscribe and /api/email/resubscribe render the same premium-dark
 * card with an optional POST-form button. These bare API route handlers have no
 * `[locale]` segment, so the action page uses the product's single English locale.
 */
const PAGE_BG = '#0A0A0B';
const PAGE_SURFACE = '#151517';
const PAGE_BORDER = '#262629';
const PAGE_TEXT = '#ECECEF';
const PAGE_MUTED = '#9A9AA3';
const PAGE_FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif";

/** A POST-form button rendered on the card (primary = accent fill, secondary = subtle outline). */
export interface ActionButton {
  /** The POST target (root-relative path with its token query, e.g. /api/email/unsubscribe?token=x). */
  action: string;
  label: string;
  variant: 'primary' | 'secondary';
}

export interface EmailActionPage {
  title: string;
  body: string;
  /** Optional POST button (the confirm action or a follow-up like resubscribe). */
  button?: ActionButton;
  status: number;
}

/** Escape text before inlining it into the HTML (titles/bodies/labels are static, action is built). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buttonHtml(b: ActionButton): string {
  const primary = b.variant === 'primary';
  const bg = primary ? PAGE_TEXT : 'transparent';
  const color = primary ? PAGE_BG : PAGE_TEXT;
  const border = primary ? PAGE_TEXT : PAGE_BORDER;
  // The token already lives in the action query; POST carries no body of its own here.
  return `<form method="POST" action="${escapeHtml(b.action)}" style="margin:22px 0 0 0;">
        <button type="submit" style="display:inline-block;font-family:${PAGE_FONT};font-size:14px;font-weight:600;color:${color};background-color:${bg};border:1px solid ${border};border-radius:10px;padding:11px 22px;cursor:pointer;">${escapeHtml(b.label)}</button>
      </form>`;
}

/**
 * Render the shared premium-dark opt-out confirmation card. `status` is the HTTP status (200 on a
 * present token, 400 on a missing one). Always text/html.
 */
export function renderEmailActionPage(opts: EmailActionPage): Response {
  const html = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PostMine</title></head>
  <body style="margin:0;background-color:${PAGE_BG};font-family:${PAGE_FONT};">
    <div style="max-width:480px;margin:0 auto;padding:64px 20px;">
      <div style="font-size:15px;font-weight:700;letter-spacing:0.4px;color:${PAGE_TEXT};margin:0 0 20px 0;">PostMine</div>
      <div style="background-color:${PAGE_SURFACE};border:1px solid ${PAGE_BORDER};border-radius:12px;padding:28px;">
        <h1 style="font-size:20px;font-weight:700;color:${PAGE_TEXT};margin:0 0 10px 0;">${escapeHtml(opts.title)}</h1>
        <p style="font-size:14px;line-height:1.6;color:${PAGE_MUTED};margin:0;">${escapeHtml(opts.body)}</p>
        ${opts.button ? buttonHtml(opts.button) : ''}
      </div>
    </div>
  </body>
</html>`;
  return new Response(html, {
    status: opts.status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}
