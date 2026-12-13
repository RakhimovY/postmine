/** The website's ping and the extension's answer. Nothing else crosses this boundary. */
export const PRESENCE_PING = { source: 'postmine-site', type: 'extension-ping' } as const;
export const PRESENCE_ANSWER = { source: 'postmine-extension', type: 'extension-present' } as const;

type PresenceTarget = Pick<Window, 'addEventListener' | 'postMessage' | 'location'>;

/** Exactly the ping shape: no extra keys, no other source or type. */
export function isPresencePing(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const message = data as Record<string, unknown>;
  return Object.keys(message).length === 2 && message.source === PRESENCE_PING.source && message.type === PRESENCE_PING.type;
}

/** Answers a ping posted from the same window; ignores every other message. */
export function installPresence(target: PresenceTarget): void {
  target.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== target || !isPresencePing(event.data)) return;
    target.postMessage(PRESENCE_ANSWER, target.location.origin);
  });
}
