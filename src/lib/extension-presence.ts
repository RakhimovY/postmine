/** Mirrors the extension's presence script (extension/src/site/presence.ts); the website never imports extension code. */
const PING = { source: 'postmine-site', type: 'extension-ping' } as const;
const ANSWER = { source: 'postmine-extension', type: 'extension-present' } as const;

/** Exactly the answer shape: no extra keys, no other source or type. */
function isAnswer(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const message = data as Record<string, unknown>;
  return Object.keys(message).length === 2 && message.source === ANSWER.source && message.type === ANSWER.type;
}

/**
 * Resolves true on the first `extension-present` reply from this window and origin, false after
 * `timeoutMs`. Installed = detected: no sign-in, no anti-forgery. Each call owns its listener; the
 * listener and the timer are both released on either outcome.
 */
export function detectExtension(timeoutMs = 500): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const listener = new AbortController();
  const settle = (present: boolean) => {
    listener.abort();
    resolve(present);
  };
  window.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin || !isAnswer(event.data)) return;
    settle(true);
  }, { signal: listener.signal });
  const timer = window.setTimeout(() => settle(false), timeoutMs);
  listener.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
  window.postMessage(PING, window.location.origin);
  return promise;
}
