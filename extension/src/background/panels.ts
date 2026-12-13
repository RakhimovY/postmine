import { isContentSender, isPanelSender } from './senders';

type ContentBinding = { tabId: number; documentId: string; nonce: string };
type PanelBinding = ContentBinding & { frameId: number; panelDocumentId: string };

/** Memory-only, per-open capabilities. A restarted worker requires an explicit reopen. */
export class PanelRegistry {
  private readonly pending = new Map<number, ContentBinding>();
  private readonly registered = new Map<number, PanelBinding>();
  private readonly ports = new Map<number, Set<ExtensionPort>>();
  constructor(private readonly extensionId: string, private readonly panelUrl: string) {}

  open(sender: ExtensionSender): string | null {
    if (!isContentSender(sender, this.extensionId)) return null;
    const tabId = sender.tab!.id!;
    this.drop(tabId);
    const nonce = crypto.randomUUID();
    this.pending.set(tabId, { tabId, documentId: sender.documentId!, nonce });
    return nonce;
  }

  register(sender: ExtensionSender, nonce: string): boolean {
    if (!isPanelSender(sender, this.extensionId, this.panelUrl)) return false;
    const tabId = sender.tab!.id!;
    const pending = this.pending.get(tabId);
    if (!pending || pending.nonce !== nonce) return false;
    // No await: consume the current nonce and pin its recipient in the same turn.
    this.pending.delete(tabId);
    this.registered.set(tabId, { ...pending, frameId: sender.frameId!, panelDocumentId: sender.documentId! });
    return true;
  }

  accepts(sender: ExtensionSender): boolean {
    if (!isPanelSender(sender, this.extensionId, this.panelUrl)) return false;
    const binding = this.registered.get(sender.tab!.id!);
    return !!binding && binding.frameId === sender.frameId && binding.panelDocumentId === sender.documentId;
  }

  track(port: ExtensionPort): void {
    const tabId = port.sender!.tab!.id!;
    const binding = this.registered.get(tabId);
    const ports = this.ports.get(tabId) ?? new Set<ExtensionPort>();
    ports.add(port); this.ports.set(tabId, ports);
    port.onDisconnect.addListener(() => {
      ports.delete(port);
      if (!ports.size && this.ports.get(tabId) === ports) this.ports.delete(tabId);
      if (port.name === 'state' && binding && this.registered.get(tabId) === binding) this.drop(tabId);
    });
  }

  close(sender: ExtensionSender, nonce: string): void {
    if (!isContentSender(sender, this.extensionId)) return;
    const tabId = sender.tab!.id!;
    const binding = this.pending.get(tabId) ?? this.registered.get(tabId);
    if (binding && binding.documentId === sender.documentId && binding.nonce === nonce) this.drop(tabId);
  }

  navigation(tabId: number, frameId: number, documentId: string): void {
    const binding = this.pending.get(tabId) ?? this.registered.get(tabId);
    if (frameId === 0 && binding && binding.documentId !== documentId) this.drop(tabId);
  }

  drop(tabId: number): void {
    this.pending.delete(tabId); this.registered.delete(tabId);
    const ports = this.ports.get(tabId);
    this.ports.delete(tabId);
    for (const port of ports ?? []) port.disconnect();
  }
}
