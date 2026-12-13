export const pinnedWebsiteOrigin: 'http://localhost:3004';
export const pinnedSupabaseOrigin: 'http://localhost:54364';
export const devExtensionId: string;
export const storeExtensionId: string;
export const storeWebsiteOrigin: string;
export const storeVersion: string;
export const presenceScript: string;
export interface ExtensionConfiguration {
  websiteOrigin: typeof pinnedWebsiteOrigin;
  supabaseOrigin: typeof pinnedSupabaseOrigin;
  anonKey: string;
  klipyApiKey?: string;
}
export interface StoreConfiguration {
  websiteOrigin: string;
  supabaseOrigin: string;
  anonKey: string;
  klipyApiKey: string;
}
export interface ManifestLike {
  version: string;
  key?: string;
  host_permissions: string[];
  content_scripts: Array<{ matches: string[]; js: string[] }>;
  [field: string]: unknown;
}
export function redirectUriFor(extensionId: string): string;
export function parseExtensionConfiguration(value: unknown): ExtensionConfiguration;
export function parseStoreConfiguration(env: Record<string, string | undefined>): StoreConfiguration;
export function browserEnvironment(configuration: { websiteOrigin: string; supabaseOrigin: string; klipyApiKey?: string }): Record<string, string | undefined>;
export function assertNoPosthogInBundle(inputs: string[]): void;
export function deriveLocalManifest<T extends ManifestLike & { name: string; key: string }>(manifest: T): T;
export function deriveStoreManifest<T extends ManifestLike>(manifest: T, origins: { websiteOrigin: string; supabaseOrigin: string }): T;
