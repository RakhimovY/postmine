


export const KLIPY_API_ORIGIN = 'https://api.klipy.com';
export const KLIPY_MEDIA_HOSTS = ['static.klipy.com', 'static1.klipy.com', 'static2.klipy.com'] as const;
export const KLIPY_MEDIA_ORIGINS = KLIPY_MEDIA_HOSTS.map((host) => `https://${host}`);

const MEDIA_HOSTS: Readonly<Record<string, true>> = Object.fromEntries(KLIPY_MEDIA_HOSTS.map((host) => [host, true]));

/** `raw` resolved against `base` (a redirect Location may be relative); null when malformed or off the allow-list. */
export function klipyMediaUrl(raw: string, base?: URL): URL | null {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  return url.protocol === 'https:' && MEDIA_HOSTS[url.hostname] === true && url.port === '' && !url.username && !url.password
    ? url
    : null;
}

/** Whether `raw` is an https URL on one of the exact KLIPY media hosts. */
export function isKlipyMediaUrl(raw: string): boolean {
  return klipyMediaUrl(raw) !== null;
}
