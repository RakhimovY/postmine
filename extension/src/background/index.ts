import { attentionNoticeMessage, config, contentCommandSchema, dictationCommandSchema, panelCommandSchema, panelRegisterSchema, portCommandSchema, type AuthStatus, type ContentCommand, type PublicReply, type SetupChanged } from '../protocol';
import { AuthCustodian, ExtensionAuthError } from './auth';
import { AuthVault } from './vault';
import { ExtensionTransport } from './transport';
import { isContentSender, isDictationCaller, isOffscreenSender, isPanelSender } from './senders';
import { DictationRelay } from './dictation';
import { PanelRegistry } from './panels';
import { SetupGate } from './setup';
import { EngageConsent } from './consent';
const panelUrl = chrome.runtime.getURL('panel.html');
const offscreenUrl = chrome.runtime.getURL('offscreen.html');
const panels = new PanelRegistry(chrome.runtime.id, panelUrl);
const PORT_NAMES: Readonly<Record<string, true>> = { state: true, composer: true, upload: true };
const statePorts = new Set<ExtensionPort>();
const generationFlights = new Map<string, Promise<PublicReply>>();
const vault = new AuthVault(chrome.storage.local);
const auth = new AuthCustodian(vault, chrome.identity, chrome.runtime.id, __POSTMINE_EXTENSION_IDENTITY__, config, (state: AuthStatus) => {
  if (state.state === 'signed_out') { setup.reset(); consent.reset(); }
  publish();
  if (state.state === 'signed_out') void transport.reset();
});
const transport: ExtensionTransport = new ExtensionTransport(auth, config, (ownerId, generation, requestId) => setup.refuse(ownerId, generation, requestId));
const setup = new SetupGate(auth, (command, signal) => transport.request(command, signal), () => publish(), chrome.storage.local);
const consent = new EngageConsent(auth, transport);
const dictation = new DictationRelay(transport);
/** Owner setup is part of the panel state port and the x.com push; a setup change publishes both. */
function statusWithSetup(): AuthStatus {
  const status = auth.status();
  return { ...status, setup: status.state === 'signed_in' && status.identity ? setup.stateFor(status.identity.id) : null };
}
function publish() {
  const status = statusWithSetup();
  for (const port of statePorts) {
    try { port.postMessage(status); } catch { statePorts.delete(port); }
  }
  void broadcastSetup(status);
}
 
async function broadcastSetup(status: AuthStatus) {
  const ownerId = status.state === 'signed_in' ? status.identity?.id ?? null : null;
  const message: SetupChanged = { type: 'SETUP_CHANGED', state: ownerId ? 'signed_in' : 'signed_out', ownerId, setup: ownerId ? status.setup ?? null : null };
  const tabs = await chrome.tabs.query({}).catch(() => []);
  await Promise.all(tabs.map((tab) => tab.id === undefined ? undefined : chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => undefined)));
}
 
function attentionToTab(tabId: number | undefined, frameId: number): Promise<boolean> {
  if (tabId === undefined) return Promise.resolve(false);
  return chrome.tabs.sendMessage(tabId, attentionNoticeMessage, { frameId }).then(() => true, () => false);
}
const ready = auth.ready.then(() => transport.reset());
// Startup refresh joins the same single flight as API requests, without blocking the first public UI slice.
void ready.then(async () => {
  if (auth.status().state !== 'signed_in') return;
  await auth.accessToken();
  const owner = auth.status().identity?.id;
  if (owner) await setup.refresh(owner);
}).catch(() => {
  // The next explicit request exposes 401/503; no product operation is replayed.
});

 
function serverRequest(command: Extract<ContentCommand, { type: 'GENERATE_REPLY' | 'IMPROVE_REPLY' | 'IMPROVE_POST' }>): { path: string; body: unknown } {
  if (command.type === 'IMPROVE_POST') {
    const { draft, ...operation } = command.input;
    return { path: '/api/composer/rewrite', body: { text: draft, ...operation } };
  }
  return { path: command.type === 'IMPROVE_REPLY' ? '/api/feeds/reply/improve' : '/api/feeds/reply/generate', body: { surface: 'x_post', ...command.input } };
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  const panel = panels.accepts(sender);
  const content = isContentSender(sender, chrome.runtime.id);
  const registration = panelRegisterSchema.safeParse(message);
  if (registration.success && isPanelSender(sender, chrome.runtime.id, panelUrl)) {
    reply({ status: panels.register(sender, registration.data.nonce) ? 200 : 403 });
    return;
  }
  const dictationCommand = dictationCommandSchema.safeParse(message);
  if (dictationCommand.success) {
    // The offscreen document is never a command source; the panel and the x.com content script are the only callers.
    const allowed = isDictationCaller(sender, chrome.runtime.id, panelUrl) && !isOffscreenSender(sender, chrome.runtime.id, offscreenUrl);
    void ready.then(() => (allowed ? dictation.handle(dictationCommand.data) : { status: 403 })).then(reply, () => reply({ status: 503 }));
    return true;
  }
  const parsed = panel ? panelCommandSchema.safeParse(message) : contentCommandSchema.safeParse(message);
  // Opening wakes a cold worker without waiting for credentials or a browser user gesture.
  if (content && parsed.success) {
    if (parsed.data.type === 'OPEN_PANEL') { reply({ status: 200, nonce: panels.open(sender) }); return; }
    if (parsed.data.type === 'CLOSE_PANEL') { panels.close(sender, parsed.data.nonce); reply({ status: 200 }); return; }
  }
  void (async () => {
    await ready;
    if ((!panel && !content) || (panel && !panels.accepts(sender))) return { status: 403 };
    if (!parsed.success) return { status: 403 };
    const command = parsed.data;
    if (command.type === 'CONSENT_STATUS' && content) return consent.status(command.ownerId);
    if (command.type === 'CONSENT_ACCEPT' && content) return consent.accept(command.ownerId);
    if (command.type === 'AUTH_STATUS') {
      if (command.refresh && auth.status().state === 'signed_in') {
        const owner = auth.status().identity?.id;
        if (owner) await setup.refresh(owner);
      }
      if (!command.credits) return statusWithSetup();
      const generation = vault.generation;
      const response = await transport.request({ type: 'COMPOSER_REQUEST', id: crypto.randomUUID(), path: '/api/credits/snapshot', method: 'GET' }, new AbortController().signal);
      const body: unknown = await response.json();
      return generation === vault.generation ? { ...statusWithSetup(), credits: { status: response.status, body } } : statusWithSetup();
    }
    if (command.type === 'LOGIN' && panel) return auth.login();
    if (command.type === 'LOGOUT' && panel) return auth.logout();
    if (command.type === 'PRODUCTS' && content) {
      const owner = auth.status().identity?.id;
      if (!owner) return { status: 401, body: { error: 'unauthorized' } };
      const response = await transport.request({ type: 'COMPOSER_REQUEST', id: crypto.randomUUID(), path: '/api/products', method: 'GET', ownerId: owner }, new AbortController().signal);
      return { status: response.status, body: await response.json().catch(() => null) };
    }
    if ((command.type !== 'GENERATE_REPLY' && command.type !== 'IMPROVE_REPLY' && command.type !== 'IMPROVE_POST') || !content) return { status: 403 };
    const key = `${sender.tab!.id}:${sender.documentId}`;
    if (generationFlights.has(key)) return { status: 409, body: { error: 'generation_in_flight' } };
    const operation = (async () => {
      const generation = vault.generation;
      // The notice for this request, when the transport refused it as onboarding_required. The answer is acknowledged only if the tab received it.
      const notice: { delivered?: Promise<boolean> } = {};
      const request = serverRequest(command);
      const response = await transport.request({ type: 'COMPOSER_REQUEST', id: crypto.randomUUID(), path: request.path,
        method: 'POST', ownerId: command.ownerId, headers: { 'content-type': 'application/json' }, body: JSON.stringify(request.body) }, new AbortController().signal, () => { notice.delivered = attentionToTab(sender.tab?.id, sender.frameId ?? 0); });
      const body: unknown = await response.json();
      if (vault.generation !== generation) return { status: 401, body: { error: 'unauthorized' } };
      const attention = notice.delivered !== undefined && await notice.delivered;
      return attention ? { status: response.status, body, attention: true } : { status: response.status, body };
    })();
    generationFlights.set(key, operation);
    try { return await operation; } finally { generationFlights.delete(key); }
  })().then(reply, (error: unknown) => reply({ status: error instanceof ExtensionAuthError ? error.status : 503,
    body: { error: error instanceof ExtensionAuthError && error.status === 401 ? 'unauthorized' : 'authentication_unavailable' } }));
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  // The surface's dictation port: its disconnect cancels a recording the surface no longer controls (no charge). Not a panel-registry port.
  if (port.name === 'dictation') {
    if (port.sender && isDictationCaller(port.sender, chrome.runtime.id, panelUrl)) dictation.follow(port);
    else port.disconnect();
    return;
  }
  if (!port.sender || !panels.accepts(port.sender) || !PORT_NAMES[port.name]) { port.disconnect(); return; }
  panels.track(port);
  const ids = new Set<string>();
  port.onDisconnect.addListener(() => { statePorts.delete(port); for (const id of ids) transport.cancel(id); });
  port.onMessage.addListener((message) => {
    void ready.then(async () => {
      if (!port.sender || !panels.accepts(port.sender)) { port.disconnect(); return; }
      const parsed = portCommandSchema.safeParse(message);
      if (!parsed.success) { port.disconnect(); return; }
      const command = parsed.data;
      if (command.type === 'CANCEL') { if (ids.has(command.id)) transport.cancel(command.id); return; }
      if (ids.has(command.id)) return;
      ids.add(command.id);
      try {
        if (port.name === 'composer' && command.type === 'COMPOSER_REQUEST') {
          if (!command.ownerId) throw new ExtensionAuthError(401, 'login_required');
          await transport.serve(port, command);
        }
        else if (port.name === 'upload' && command.type === 'UPLOAD') await transport.upload(port, command.id);
      } finally { ids.delete(command.id); }
    }).catch(() => {
      const parsed = portCommandSchema.safeParse(message);
      if (!parsed.success) return;
      try { port.postMessage({ type: 'ERROR', id: parsed.data.id }); } catch { /* Caller disconnected. */ }
    });
  });
  if (port.name === 'state') void ready.then(() => {
    if (!port.sender || !panels.accepts(port.sender)) { port.disconnect(); return; }
    statePorts.add(port); port.postMessage(statusWithSetup());
  }).catch(() => port.disconnect());
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.id === undefined) return;
  void chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' }, { frameId: 0 }).catch(() => { /* No content script on this tab. */ });
});
chrome.tabs.onRemoved.addListener((tabId) => panels.drop(tabId));
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentId }) => panels.navigation(tabId, frameId, documentId));
