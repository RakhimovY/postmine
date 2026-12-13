import { z } from 'zod';

const handshakeSchema = z.object({ nonce: z.uuid() }).strict();

/** Listen until a nonce is accepted, not until an untrusted parent sends its first message. */
export function listenForPanelHandshake(accepted: (port: MessagePort) => void): () => void {
  let listening = true;
  const candidates = new Set<MessagePort>();
  const stop = () => {
    listening = false;
    window.removeEventListener('message', receive);
    for (const port of candidates) port.close();
    candidates.clear();
  };
  const receive = (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent || event.origin !== 'https://x.com') {
      for (const port of event.ports) port.close();
      return;
    }
    const message = handshakeSchema.safeParse(event.data);
    const port = event.ports[0];
    if (!message.success || !port || event.ports.length !== 1) {
      for (const candidate of event.ports) candidate.close();
      return;
    }
    candidates.add(port);
    void chrome.runtime.sendMessage<{ status: number }>({ type: 'PANEL_REGISTER', nonce: message.data.nonce }).then((reply) => {
      candidates.delete(port);
      if (listening && reply?.status === 200) {
        stop();
        port.postMessage({ type: 'PANEL_READY' });
        accepted(port);
      } else port.close();
    }, () => { candidates.delete(port); port.close(); });
  };
  window.addEventListener('message', receive);
  return stop;
}
