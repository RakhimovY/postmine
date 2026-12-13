export function isPanelSender(sender: ExtensionSender, extensionId: string, panelUrl: string): boolean {
  return sender.id === extensionId && sender.url === panelUrl && !!sender.documentId
    && sender.tab?.id !== undefined && Number.isInteger(sender.frameId) && sender.frameId! > 0;
}
export function isContentSender(sender: ExtensionSender, extensionId: string): boolean {
  if (sender.id !== extensionId || sender.frameId !== 0 || sender.tab?.id === undefined || !sender.documentId || !sender.url) return false;
  try {
    const url = new URL(sender.url);
    return url.origin === 'https://x.com' && !url.username && !url.password && (!sender.origin || sender.origin === 'https://x.com');
  } catch { return false; }
}
/** Dictation callers are stateless by identity: the panel frame or the x.com content script, registered or not. A worker restart drops the panel registry, and a recording still needs its stop. */
export function isDictationCaller(sender: ExtensionSender, extensionId: string, panelUrl: string): boolean {
  return isPanelSender(sender, extensionId, panelUrl) || isContentSender(sender, extensionId);
}
/** The offscreen document is the extension's own page with no tab: it drives the microphone and is never a command source. */
export function isOffscreenSender(sender: ExtensionSender, extensionId: string, offscreenUrl: string): boolean {
  return sender.id === extensionId && sender.url === offscreenUrl && sender.tab === undefined;
}
