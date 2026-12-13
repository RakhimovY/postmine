import { z } from 'zod';
import { CANONICAL_UUID, extensionApiUrl } from '../../../src/lib/auth/extension-api-contract';
import type { ApiRequest } from '../protocol';
import { AuthCustodian, ExtensionAuthError } from './auth';
import { uploadBlobOperation } from '../platform/upload-store';

type UploadGrant = { generation: number };
const allocatedTargetSchema = z.object({ bucket: z.string(), path: z.string() });
const imageResponseSchema = z.object({
  uploads: z.array(allocatedTargetSchema).optional(), upload: allocatedTargetSchema.optional(),
  bucket: z.string().optional(), path: z.string().optional(), ready: z.boolean().optional(),
});
export class ExtensionTransport {
  private readonly grants = new Map<string, UploadGrant>();
  private readonly requests = new Map<string, AbortController>();
  constructor(private readonly auth: AuthCustodian, private readonly configuration: { websiteOrigin: string; supabaseOrigin: string; anonKey: string },
    private readonly onboardingRefused: (ownerId: string, generation: number, requestId: string) => void) {}
  async reset() {
    for (const controller of this.requests.values()) controller.abort();
    this.grants.clear();
    await uploadBlobOperation('clear');
  }
  cancel(id: string) { this.requests.get(id)?.abort(); }
   
  async request(command: ApiRequest, signal: AbortSignal, onAttention?: () => void): Promise<Response> {
    const url = extensionApiUrl(command.path, this.configuration.websiteOrigin, command.method);
    if (!url) return Response.json({ error: 'extension_route_not_allowed' }, { status: 403 });
    if (command.ownerId && command.ownerId !== this.auth.status().identity?.id)
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    const headers = new Headers();
    for (const [key, value] of Object.entries(command.headers ?? {})) {
      const lower = key.toLowerCase();
      if (lower === 'content-type' && value === 'application/json') headers.set(lower, value);
      else if (lower === 'x-publish-operation-id' && CANONICAL_UUID.test(value)) headers.set(lower, value);
      else return Response.json({ error: 'extension_header_not_allowed' }, { status: 403 });
    }
    const generation = this.auth.vault.generation;
    let token: string;
    try { token = await this.auth.accessToken(); }
    catch (error) {
      const status = error instanceof ExtensionAuthError ? error.status : 503;
      return Response.json({ error: status === 401 ? 'unauthorized' : 'authentication_unavailable' }, { status });
    }
    if (generation !== this.auth.vault.generation) return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (command.ownerId && command.ownerId !== this.auth.status().identity?.id)
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    headers.set('authorization', `Bearer ${token}`);
    const owner = this.auth.status().identity?.id;
    const response = await fetch(url, { method: command.method, headers, body: command.body,
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal });
    if (response.status === 403) {
      // Read a clone so the caller still receives the untouched response; the generation is re-checked after the parse.
      const refusal = await response.clone().json().catch(() => null) as { error?: unknown } | null;
      if (refusal?.error === 'onboarding_required' && owner && generation === this.auth.vault.generation) {
        this.onboardingRefused(owner, generation, command.id);
        onAttention?.();
      }
    }
    if (generation !== this.auth.vault.generation) {
      await response.body?.cancel();
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    if (response.status === 401) {
      const body = await response.text();
      if (generation === this.auth.vault.generation) await this.auth.clear();
      return new Response(body, { status: 401, headers: { 'content-type': 'application/json' } });
    }
    if (response.ok && url.pathname === '/api/composer/images') {
      const text = await response.text();
      const body = imageResponseSchema.parse(JSON.parse(text));
      const targets = body.uploads ?? (body.upload ? [body.upload] : body.bucket && body.path && !body.ready ? [{ bucket: body.bucket, path: body.path }] : []);
      for (const target of targets) {
        const key = `${target.bucket}\0${target.path}`;
        if (generation === this.auth.vault.generation) this.grants.set(key, { generation });
      }
      if (generation !== this.auth.vault.generation) return Response.json({ error: 'unauthorized' }, { status: 401 });
      return new Response(text, { status: response.status, headers: response.headers });
    }
    if (generation !== this.auth.vault.generation) {
      await response.body?.cancel();
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    return response;
  }
  async serve(port: ExtensionPort, command: ApiRequest): Promise<void> {
    if (!CANONICAL_UUID.test(command.id) || this.requests.has(command.id)) return;
    const controller = new AbortController();
    this.requests.set(command.id, controller);
    try {
      const attention = () => { try { port.postMessage({ type: 'ATTENTION', id: command.id }); } catch { /* A disconnected caller has no panel to notify. */ } };
      const response = await this.request(command, controller.signal, attention);
      const headers: Record<string, string> = {};
      for (const key of ['content-type', 'content-disposition', 'cache-control', 'x-analytics-as-of', 'x-analytics-data-stamp', 'x-analytics-has-csv', 'x-analytics-cutoff', 'x-chat-thread-id']) {
        const value = response.headers.get(key);
        if (value) headers[key] = value;
      }
      port.postMessage({ type: 'RESPONSE', id: command.id, status: response.status, headers });
      if (response.body && headers['content-type']?.startsWith('image/')) {
        // Image bytes (the Klipy GIF) cross as base64: UTF-8 text decoding would corrupt them.
        const reader = response.body.getReader();
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          let binary = '';
          for (const byte of chunk.value) binary += String.fromCharCode(byte);
          port.postMessage({ type: 'BYTES', id: command.id, base64: btoa(binary) });
        }
      } else if (response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const text = decoder.decode(chunk.value, { stream: true });
          if (text) port.postMessage({ type: 'CHUNK', id: command.id, text });
        }
        const text = decoder.decode();
        if (text) port.postMessage({ type: 'CHUNK', id: command.id, text });
      }
      port.postMessage({ type: 'END', id: command.id });
    } catch {
      try { port.postMessage({ type: 'ERROR', id: command.id }); } catch { /* Disconnected caller owns cancellation. */ }
    } finally { this.requests.delete(command.id); }
  }
  async upload(port: ExtensionPort, id: string): Promise<void> {
    if (!CANONICAL_UUID.test(id) || this.requests.has(id)) return;
    const controller = new AbortController();
    this.requests.set(id, controller);
    let status = 503;
    try {
      const handoff = await uploadBlobOperation('get', id);
      if (!handoff) { status = 403; return; }
      const key = `${handoff.bucket}\0${handoff.path}`;
      const grant = this.grants.get(key);
      if (!grant || grant.generation !== this.auth.vault.generation) { status = 403; return; }
      const token = await this.auth.accessToken();
      if (grant.generation !== this.auth.vault.generation) { status = 401; return; }
      const url = `${this.configuration.supabaseOrigin}/storage/v1/object/${encodeURIComponent(handoff.bucket)}/${handoff.path.split('/').map(encodeURIComponent).join('/')}`;
      const response = await fetch(url, { method: 'POST', credentials: 'omit', redirect: 'error', signal: controller.signal,
        headers: { Authorization: `Bearer ${token}`, apikey: this.configuration.anonKey, 'Content-Type': handoff.blob.type, 'x-upsert': 'false' }, body: handoff.blob });
      status = response.status;
      // Keep the original grant for the native manual Retry path; no byte request is replayed here.
    } catch (error) { if (error instanceof ExtensionAuthError) status = error.status; }
    finally {
      this.requests.delete(id);
      await uploadBlobOperation('delete', id);
      try { port.postMessage({ id, status }); } catch { /* Caller closed/cancelled the native media flow. */ }
    }
  }
}
