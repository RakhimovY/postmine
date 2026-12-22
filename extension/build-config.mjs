import { createHash } from 'node:crypto';
import { z } from 'zod';

 
export const pinnedWebsiteOrigin = 'http://localhost:3004';
export const pinnedSupabaseOrigin = 'http://localhost:54364';

// Extension identities. The dev id is the one the stand manifest key pins; the store id is assigned by the Chrome Web Store (permanent).
export const devExtensionId = 'caiabaojkkhomegfbadljienmekinpch';
export const storeExtensionId = 'ggbgajdcpikdpfngfbkobdhbjoalhppm';
export const storeWebsiteOrigin = 'https://postmine.tech';
export const storeVersion = '1.0.16';
// The content script that answers the website's extension-presence ping; its matches are the only website origin it carries.
export const presenceScript = 'presence.js';

export function redirectUriFor(extensionId) {
  return `https://${extensionId}.chromiumapp.org/auth/callback`;
}

const configurationSchema = z.object({
  websiteOrigin: z.literal(pinnedWebsiteOrigin), supabaseOrigin: z.literal(pinnedSupabaseOrigin),
  // Local setup emits HS256 JWTs. Zod checks the header, but Node's base64url decoder skips invalid characters.
  anonKey: z.jwt({ alg: 'HS256' }).refine(isPublicAnonKey).refine((key) => {
    const parts = key.split('.');
    return parts[2]?.length === 43 && parts.every((part) => Buffer.from(part, 'base64url').toString('base64url') === part);
  }),
  klipyApiKey: z.string().min(1).optional(),
}).strict();

/** Validates extension/config.local.json. The error names the offending fields only, never their values. */
export function parseExtensionConfiguration(value) {
  const result = configurationSchema.safeParse(value);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.') || 'configuration'))].join(', ');
    throw new Error(`extension/config.local.json has invalid fields: ${fields}`);
  }
  return result.data;
}

/** The public anon key only: a service-role credential or a secret key never enters a public package. */
function isPublicAnonKey(key) {
  if (key.startsWith('sb_secret_')) return false;
  const segments = key.split('.');
  if (segments.length !== 3) return true;
  try {
    const claims = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
    return claims.role === 'anon';
  } catch { return false; }
}

/** The production Supabase project URL: https://<20 lowercase letters/digits>.supabase.co, nothing else (no port, path, query or trailing dot). */
const storeSupabaseUrl = /^https:\/\/[a-z0-9]{20}\.supabase\.co$/;

/** Validates the store build inputs from the environment. The error names the fields only, never their values. */
export function parseStoreConfiguration(env) {
  const invalid = [];
  const supabaseUrl = env.EXTENSION_STORE_SUPABASE_URL ?? '';
  if (!storeSupabaseUrl.test(supabaseUrl)) invalid.push('EXTENSION_STORE_SUPABASE_URL');
  const anonKey = (env.EXTENSION_STORE_ANON_KEY ?? '').trim();
  if (!anonKey || !isPublicAnonKey(anonKey)) invalid.push('EXTENSION_STORE_ANON_KEY');
  const klipyApiKey = (env.EXTENSION_STORE_KLIPY_API_KEY ?? '').trim();
  if (!klipyApiKey) invalid.push('EXTENSION_STORE_KLIPY_API_KEY');
  if (invalid.length) throw new Error(`Store build inputs are invalid: ${invalid.join(', ')}. Values are never printed; set them from the production Supabase project.`);
  return { websiteOrigin: storeWebsiteOrigin, supabaseOrigin: supabaseUrl, anonKey, klipyApiKey };
}

/** The public browser constants compiled into a build (esbuild `process.env` define). The GIF picker reads the KLIPY key from here. */
export function browserEnvironment(configuration) {
  return {
    NODE_ENV: 'production', NEXT_PUBLIC_KLIPY_API_KEY: configuration.klipyApiKey,
    NEXT_PUBLIC_ORIGIN: configuration.websiteOrigin, NEXT_PUBLIC_SUPABASE_URL: configuration.supabaseOrigin,
  };
}

 
export function assertNoPosthogInBundle(inputs) {
  if (inputs.some((input) => /posthog/i.test(input))) throw new Error('posthog-js entered an extension bundle.');
}

/** The unpacked build keeps the reviewed development key and has its own name in Chrome. */
export function deriveLocalManifest(manifest) {
  const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
  if (id !== devExtensionId) throw new Error('The public manifest key does not match the reviewed development identity.');
  return { ...manifest, name: `${manifest.name} (Local)` };
}

/** Store manifest: the stand manifest without its dev key, with the production website and Supabase origins only. */
export function deriveStoreManifest(manifest, { websiteOrigin, supabaseOrigin }) {
  const store = { ...manifest, version: storeVersion, host_permissions: [`${websiteOrigin}/*`, `${supabaseOrigin}/*`] };
  delete store.key;
  store.content_scripts = manifest.content_scripts.map((script) => script.js.includes(presenceScript) ? { ...script, matches: [`${websiteOrigin}/*`] } : script);
  return store;
}
