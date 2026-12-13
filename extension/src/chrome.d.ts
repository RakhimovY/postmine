interface ExtensionSender { id?: string; url?: string; origin?: string; frameId?: number; documentId?: string; tab?: { id?: number; windowId: number; url?: string }; }
interface ExtensionPort {
  name: string; sender?: ExtensionSender;
  postMessage(message: unknown): void; disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void; removeListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}
interface ExtensionNavigation { tabId: number; frameId: number; documentId: string; }
interface ExtensionNavigationEvent { addListener(listener: (details: ExtensionNavigation) => void): void; }
interface ExtensionStorageChange { oldValue?: unknown; newValue?: unknown; }
declare const chrome: {
  runtime: {
    id: string; getURL(path: string): string;
    getContexts(filter: { contextTypes: string[] }): Promise<unknown[]>;
    sendMessage<T = unknown>(message: unknown): Promise<T>;
    connect(options: { name: string }): ExtensionPort;
    onMessage: { addListener(listener: (message: unknown, sender: ExtensionSender, reply: (response: unknown) => void) => boolean | void): void };
    onConnect: { addListener(listener: (port: ExtensionPort) => void): void };
  };
  storage: { local: {
    setAccessLevel(options: { accessLevel: 'TRUSTED_CONTEXTS' }): Promise<void>;
    get(keys: string | string[]): Promise<Record<string, unknown>>;
    set(values: Record<string, unknown>): Promise<void>; remove(keys: string | string[]): Promise<void>;
  }; sync: {
    get(keys: string | string[]): Promise<Record<string, unknown>>;
    set(values: Record<string, unknown>): Promise<void>;
  }; onChanged: {
    addListener(listener: (changes: Record<string, ExtensionStorageChange>, area: string) => void): void;
    removeListener(listener: (changes: Record<string, ExtensionStorageChange>, area: string) => void): void;
  } };
  identity: { getRedirectURL(path?: string): string; launchWebAuthFlow(options: { url: string; interactive: true }): Promise<string | undefined> };
  action: { onClicked: { addListener(listener: (tab: { id?: number; url?: string }) => void): void } };
  tabs: {
    create(options: { url: string }): Promise<unknown>;
    query(queryInfo: Record<string, never>): Promise<Array<{ id?: number }>>;
    sendMessage(tabId: number, message: unknown, options: { frameId: number }): Promise<unknown>;
    onRemoved: { addListener(listener: (tabId: number) => void): void };
  };
  webNavigation: {
    onCommitted: ExtensionNavigationEvent;
  };
  offscreen: {
    createDocument(parameters: { url: string; reasons: string[]; justification: string }): Promise<void>;
    closeDocument(): Promise<void>;
  };
};
declare const __POSTMINE_CONFIG__: { websiteOrigin: string; supabaseOrigin: string; anonKey: string; klipyApiKey?: string };
declare const __POSTMINE_EXTENSION_IDENTITY__: { id: string; redirectUri: string };
declare const __POSTMINE_CONTENT_CSS__: readonly [string, string];
declare module '*.module.css' {
  const styles: Readonly<Record<string, string>>;
  export default styles;
}
