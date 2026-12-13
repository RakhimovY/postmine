import type { DictationAction, DictationCapture, DictationCaptureStarter } from '../../../src/components/dash/composer/dictation/capture';
import type { DictationCommand, DictationRelayReply } from '../protocol';

const LEVEL_MS = 100;

/** A message to the background relay; an unreachable worker is a failed reply, never a thrown error in the caller. */
function send(command: DictationCommand): Promise<DictationRelayReply> {
  return chrome.runtime.sendMessage<DictationRelayReply>(command).catch(() => ({ status: 503 }));
}

/** Ends this surface's claim on the recording: a done message, then the disconnect. A port the worker already dropped is a no-op. */
function release(port: ExtensionPort): void {
  try {
    port.postMessage({ done: true });
    port.disconnect();
  } catch {
    // The worker dropped the port (a restart): the offscreen silence watch ends the recording within 5 s unless the surface stops it first.
  }
}



export const extensionDictation: DictationCaptureStarter = async () => {
  const requestId = crypto.randomUUID();
  const started = await send({ type: 'DICTATION_START', requestId });
  if (started.status !== 200) throw new Error(`dictation ${started.status}`);
  const port = chrome.runtime.connect({ name: 'dictation' });
  port.postMessage({ requestId });
  let level = 0;
  const poll = window.setInterval(() => {
    void send({ type: 'DICTATION_LEVEL', requestId }).then((reply) => { level = reply.level ?? 0; });
  }, LEVEL_MS);
  return {
    level: () => level,
    async stop(action: DictationAction) {
      window.clearInterval(poll);
      release(port);
      const reply = await send({ type: 'DICTATION_STOP', requestId, action });
      if (reply.status !== 200) throw new Error(`dictation stop ${reply.status}`);
      const body = reply.body as { text?: unknown } | undefined;
      return typeof body?.text === 'string' ? body.text : '';
    },
    cancel() {
      window.clearInterval(poll);
      release(port);
      void send({ type: 'DICTATION_CANCEL', requestId });
    },
  } satisfies DictationCapture;
};
