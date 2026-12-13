

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}
export async function GET(request: Request): Promise<Response> {
  const rawCode = new URL(request.url).searchParams.get('code') ?? '';
  const safeCode = escapeHtml(rawCode).slice(0, 128);
  const codeLine = safeCode
    ? `<p>Confirmation code: <code>${safeCode}</code></p>`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Data deletion status - PostMine</title>
</head>
<body style="font-family: system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5;">
<h1>Data deletion complete</h1>
<p>Your Threads account data (the connection and any associated publishing records) has been deleted from PostMine.</p>
${codeLine}
<p>Questions about this request? Contact <a href="mailto:support@postmine.tech">support@postmine.tech</a>.</p>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}
