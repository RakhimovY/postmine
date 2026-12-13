


const HANDLE_PATTERN = /^[A-Za-z0-9_]{1,15}$/;
const X_HOSTS: Record<string, true> = {
  'x.com': true,
  'www.x.com': true,
  'twitter.com': true,
  'www.twitter.com': true,
};

export function parseHandleInput(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0) return null;

  if (value.startsWith('http://') || value.startsWith('https://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (X_HOSTS[url.hostname.toLowerCase()] !== true) return null;
    const first = url.pathname.split('/').find((segment) => segment.length > 0);
    if (!first) return null;
    return candidateHandle(first);
  }

  return candidateHandle(value);
}

/** Strip one leading '@' and enforce the closed handle shape. */
function candidateHandle(value: string): string | null {
  const stripped = value.startsWith('@') ? value.slice(1) : value;
  return HANDLE_PATTERN.test(stripped) ? stripped : null;
}
