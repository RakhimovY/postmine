import type { DictationCommand, DictationRelayReply, OffscreenCommand, OffscreenReply } from '../protocol';
import type { ExtensionTransport } from './transport';

const OFFSCREEN_PATH = 'offscreen.html';
const OFFSCREEN_UNAVAILABLE: OffscreenReply = { status: 503 };
/** The complete request (the charge and the text) has the website's 15 s cap; past it the take fails and the control goes idle. */
const COMPLETE_MS = 15_000;

/** Creates the offscreen document once. It is shared by every recording and stays open: a finished recording releases its microphone tracks, so it holds no mic. */
async function ensureOffscreen(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length === 0) {
    await chrome.offscreen.createDocument({ url: OFFSCREEN_PATH, reasons: ['USER_MEDIA'], justification: 'Microphone capture for dictation.' });
  }
}

function toOffscreen(command: OffscreenCommand): Promise<OffscreenReply> {
  return chrome.runtime.sendMessage<OffscreenReply>(command).catch(() => OFFSCREEN_UNAVAILABLE);
}

/**
 * The dictation relay (contract r4): the session and complete routes run here with the bearer; the offscreen document holds
 * the microphone and streams straight to Soniox with the temporary key. Audio never passes the background. The worker keeps
 * no recording state: every stop, cancel and level read is addressed by request id to the offscreen document, so a worker
 * restart mid-recording loses nothing. The offscreen document is never closed here: another request may own it.
 */
export class DictationRelay {
  constructor(private readonly transport: ExtensionTransport) {}

  async handle(command: DictationCommand): Promise<DictationRelayReply> {
    if (command.type === 'DICTATION_START') return this.start(command.requestId);
    if (command.type === 'DICTATION_LEVEL') {
      const reply = await toOffscreen({ target: 'offscreen', type: 'DICTATION_LEVEL', requestId: command.requestId });
      return { status: 200, level: reply.level ?? 0 };
    }
    if (command.type === 'DICTATION_CANCEL') {
      await toOffscreen({ target: 'offscreen', type: 'DICTATION_CANCEL', requestId: command.requestId });
      await this.complete({ requestId: command.requestId, durationMs: 0, transcript: '', action: 'none', cancel: true });
      return { status: 200 };
    }
    return this.stop(command.requestId, command.action);
  }

  

  follow(port: ExtensionPort): void {
    let requestId: string | null = null;
    port.onMessage.addListener((message) => {
      const body = message as { requestId?: unknown; done?: unknown };
      if (requestId === null && typeof body.requestId === 'string') requestId = body.requestId;
      else if (body.done === true) requestId = null;
    });
    port.onDisconnect.addListener(() => {
      if (requestId !== null) void this.handle({ type: 'DICTATION_CANCEL', requestId });
    });
  }

  private async start(requestId: string): Promise<DictationRelayReply> {
    const session = await this.transport.request({ type: 'COMPOSER_REQUEST', id: crypto.randomUUID(), path: '/api/dictation/session', method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId }) }, new AbortController().signal);
    if (!session.ok) return { status: session.status, body: await session.json().catch(() => null) };
    const granted = await session.json() as { apiKey: string; model: string; terms: string[] };
    let started: OffscreenReply;
    try {
      await ensureOffscreen();
      started = await toOffscreen({ target: 'offscreen', type: 'DICTATION_START', requestId, session: { apiKey: granted.apiKey, model: granted.model, terms: granted.terms } });
    } catch {
      started = OFFSCREEN_UNAVAILABLE;
    }
    if (started.status === 200) return { status: 200 };
    // Nothing was recorded: release this request's reservation. A refused microphone also opens the one visible grant step.
    await this.complete({ requestId, durationMs: 0, transcript: '', action: 'none', cancel: true });
    if (started.status === 403) {
      await chrome.tabs.create({ url: chrome.runtime.getURL(`${OFFSCREEN_PATH}?grant=1`) }).catch(() => {});
      return { status: 403, body: { error: 'microphone_grant' } };
    }
    return { status: 503, body: { error: 'dictation_unavailable' } };
  }

  private async stop(requestId: string, action: 'none' | 'improve_grammar' | 'translate_en'): Promise<DictationRelayReply> {
    const finished = await toOffscreen({ target: 'offscreen', type: 'DICTATION_STOP', requestId });
    if (finished.status !== 200 || finished.durationMs === undefined || finished.transcript === undefined) {
      await this.complete({ requestId, durationMs: 0, transcript: '', action: 'none', cancel: true });
      return { status: 503, body: { error: 'dictation_unavailable' } };
    }
    const cancel = finished.cancel === true || finished.failed === true;
    const response = await this.complete({ requestId, durationMs: finished.durationMs, transcript: finished.transcript, action, ...(cancel ? { cancel: true } : {}) });
    if (finished.failed) return { status: 503, body: { error: 'dictation_failed' } };
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  private async complete(body: Record<string, unknown>): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), COMPLETE_MS);
    try {
      return await this.transport.request({ type: 'COMPOSER_REQUEST', id: crypto.randomUUID(), path: '/api/dictation/complete', method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}
