import { authStatusSchema, config, transportEventSchema, type ApiRequest } from '../protocol';
import { ATTENTION_ACKNOWLEDGED } from '../../../src/components/dash/composer/composer-client';
import { notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import { extensionApiUrl } from '../../../src/lib/auth/extension-api-contract';
let currentOwnerId: string | undefined;
export function setTransportOwner(ownerId: string | undefined): void { currentOwnerId = ownerId; }

/** A lexical default-fetch adapter; public GIF/media fetches remain the original public requests. */
export async function extensionFetch(input: RequestInfo | URL, init?: RequestInit, ownerId = currentOwnerId): Promise<Response> {
  const request = input instanceof Request ? input : null;
  const raw = request ? request.url : String(input);
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const path = raw.startsWith(config.websiteOrigin + '/') ? raw.slice(config.websiteOrigin.length) : raw;
  const url = extensionApiUrl(path, config.websiteOrigin, method);
  if (!url) {
    if (raw.startsWith('/api/') || raw.startsWith(config.websiteOrigin)) throw new Error('extension_route_not_allowed');
    return fetch(input, { ...init, credentials: 'omit' });
  }
  const signal = init?.signal ?? request?.signal;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const headers = new Headers(init?.headers ?? request?.headers);
  const forwarded: Record<string, string> = {};
  for (const key of ['content-type', 'x-publish-operation-id']) {
    const value = headers.get(key);
    if (value) forwarded[key] = value;
  }
  const body = init?.body ?? (request && method !== 'GET' ? await request.clone().text() : undefined);
  if (body !== undefined && body !== null && typeof body !== 'string') throw new Error('extension_body_not_allowed');
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (location.origin === 'https://x.com') {
    if (method !== 'GET' || url.pathname !== '/api/credits/snapshot') throw new Error('extension_route_not_allowed');
    const status = authStatusSchema.parse(await chrome.runtime.sendMessage({ type: 'AUTH_STATUS', credits: true }));
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!status.credits) throw new TypeError('Balance unavailable');
    return Response.json(status.credits.body, { status: status.credits.status });
  }
  if (!ownerId) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const port = chrome.runtime.connect({ name: 'composer' });
  const id = crypto.randomUUID();
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let settled = false;
    let finished = false;
     
    let announced = false;
    const encoder = new TextEncoder();
    const finish = () => { finished = true; signal?.removeEventListener('abort', abort); port.disconnect(); };
    const abort = () => {
      if (finished) return;
      port.postMessage({ type: 'CANCEL', id });
      const error = new DOMException('Aborted', 'AbortError');
      if (settled) controller?.error(error); else reject(error);
      finish();
    };
    signal?.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      if (finished) return;
      const error = new TypeError('PostMine connection interrupted');
      if (settled) controller?.error(error); else reject(error);
      finished = true;
      signal?.removeEventListener('abort', abort);
    });
    port.onMessage.addListener((message) => {
      const parsed = transportEventSchema.safeParse(message);
      if (!parsed.success) { abort(); return; }
      const response = parsed.data;
      if (response.id !== id || finished) return;
      if (response.type === 'RESPONSE') {
        const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel() { abort(); } });
        settled = true;
        const headers = announced ? { ...response.headers, [ATTENTION_ACKNOWLEDGED]: '1' } : response.headers;
        resolve(new Response(response.status === 204 ? null : stream, { status: response.status, headers }));
      } else if (response.type === 'CHUNK') controller?.enqueue(encoder.encode(response.text ?? ''));
      else if (response.type === 'BYTES') controller?.enqueue(Uint8Array.from(atob(response.base64), (char) => char.charCodeAt(0)));
       
      else if (response.type === 'ATTENTION') {
        announced = true;
        notify({ type: 'error', title: en.login.attentionTitle, action: { label: en.login.attentionAction, onClick: () => { void chrome.tabs.create({ url: `${config.websiteOrigin}/dashboard` }).catch(() => notify({ type: 'error', title: "PostMine couldn't open the page. Try again." })); } } });
      }
      else if (response.type === 'END') { controller?.close(); finish(); }
      else if (response.type === 'ERROR') {
        const error = new TypeError('PostMine connection interrupted');
        if (settled) controller?.error(error); else reject(error);
        finish();
      }
    });
    port.postMessage({ type: 'COMPOSER_REQUEST', id, path, method, ownerId, body: body ?? undefined, headers: forwarded } satisfies ApiRequest);
  return promise;
}

 
export function routeWebsiteApiFetch(): void {
  const native = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const path = raw.startsWith(config.websiteOrigin + '/') ? raw.slice(config.websiteOrigin.length) : raw;
    return path.startsWith('/api/') ? extensionFetch(input, init) : native(input, init);
  };
}
