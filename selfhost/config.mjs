import { createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import {
  devExtensionId, pinnedSupabaseOrigin, pinnedWebsiteOrigin, redirectUriFor,
} from '../extension/build-config.mjs';

export const envPath = '.env.selfhost.local';
export const providerFields = {
  official: ['SELFHOST_X_DAILY_USD_CAP'],
  publish: ['SELFHOST_X_PUBLISH_ENABLED'],
  x: ['X_CLIENT_ID', 'X_CLIENT_SECRET'],
  openai: ['SELFHOST_CHAT_OPENAI_KEY'],
  google: ['SELFHOST_CHAT_GOOGLE_KEY'],
  'ai-openai': ['OPENAI_API_KEY'],
  'ai-google': ['GOOGLE_GENERATIVE_AI_API_KEY'],
  klipy: ['NEXT_PUBLIC_KLIPY_API_KEY'],
  twitterapi: ['SELFHOST_TWITTERAPI_KEY'],
  soniox: ['SELFHOST_DICTATION_SONIOX_KEY'],
};
export const creditCapField = 'X_API_DAILY_CREDIT_CAP';
export const readMarker = '# Configured by pnpm selfhost:configure twitterapi';
const addresses = {
  NEXT_PUBLIC_ORIGIN: pinnedWebsiteOrigin,
  NEXT_PUBLIC_SUPABASE_URL: pinnedSupabaseOrigin,
  AUTH_JWT_ISSUER: `${pinnedSupabaseOrigin}/auth/v1`,
  AUTH_REDIRECT_URLS: `${pinnedWebsiteOrigin}/api/auth/callback,${redirectUriFor(devExtensionId)}`,
  // The gateway shares web's network namespace. Next also reaches it on its public loopback URL.
  SUPABASE_INTERNAL_URL: pinnedSupabaseOrigin.replace('localhost', 'web'),
  POSTMINE_INTERNAL_URL: pinnedWebsiteOrigin.replace('localhost', 'web'),
  POSTGRES_HOST: 'db',
  POSTGRES_PORT: '5432',
};
const secretFields = ['POSTGRES_PASSWORD', 'JWT_SECRET', 'CREDENTIALS_ENCRYPTION_KEY', 'CRON_SECRET'];
const roles = { NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'service_role' };
const now = Math.floor(Date.now() / 1000);
const lifetime = 10 * 365 * 24 * 60 * 60;

export class ConfigError extends Error {}

export function fail(field, fix) {
  throw new ConfigError(`${field}: ${fix}`);
}

export function readPrivate(path, label = path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) fail(label, 'Restore a regular file, without a symlink.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (file.mode & 0o7777) !== 0o600) fail(label, 'Use a regular file with chmod 600.');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function createPrivate(path, text) {
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
}

// The unpacked extension and the local gateway use Supabase's JWT API keys.
function roleKey(role, secret, iat) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const payload = encode({ iss: addresses.AUTH_JWT_ISSUER, role, iat, exp: iat + lifetime });
  const data = `${header}.${payload}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}

export function parseEnv(text, source = envPath) {
  const env = {};
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (/^\s*(#|$)/.test(line)) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    const where = `${source} line ${index + 1}`;
    if (!match || /[$\0]|^\s*['"]/.test(match[2])) fail(where, 'Use one unquoted NAME=value per line without interpolation.');
    const [, key, value] = match;
    if (Object.hasOwn(env, key)) {
      const field = Object.hasOwn(roles, key) || key === creditCapField || Object.values(providerFields).flat().includes(key) ? key : 'variable';
      fail(where, `Remove the duplicate ${field} assignment.`);
    }
    env[key] = value;
  }
  for (const fields of Object.values(providerFields)) {
    if (fields.some(key => Object.hasOwn(env, key)) &&
        !fields.every(key => /^[A-Za-z0-9._~+/=-]+$/.test(env[key] ?? ''))) {
      fail(source, `Supply ${fields.join(' and ')} using letters, digits or ._~+/=- only.`);
    }
  }
  if (env.SELFHOST_X_PUBLISH_ENABLED !== undefined && env.SELFHOST_X_PUBLISH_ENABLED !== '1') {
    fail('SELFHOST_X_PUBLISH_ENABLED', 'Enter 1 to enable sending or run pnpm selfhost:configure publish --remove.');
  }
  const usd = env.SELFHOST_X_DAILY_USD_CAP;
  if (usd !== undefined && (!/^(?:\d+\.?\d*|\.\d+)$/.test(usd) || !Number.isFinite(Number(usd)) || Number(usd) <= 0)) {
    fail('SELFHOST_X_DAILY_USD_CAP', 'Supply a positive finite USD amount or run pnpm selfhost:configure official --remove.');
  }
  if (Object.hasOwn(env, creditCapField)) {
    // Match the server-only gateway's parseCreditCap. A legacy key alone stays inert.
    const raw = env[creditCapField].trim();
    const cap = Number(raw);
    if (!env[providerFields.twitterapi[0]] || !/^\d+$/.test(raw) || !Number.isSafeInteger(cap) || cap <= 0) {
      fail(creditCapField, 'Supply a positive whole number up to 9007199254740991 with the X data key, or run pnpm selfhost:configure twitterapi --remove.');
    }
    env[creditCapField] = String(cap);
  }
  return env;
}

export function loadConfig(text) {
  if (text === null) {
    const env = { ...addresses };
    for (const key of secretFields) env[key] = randomBytes(32).toString('hex');
    for (const [key, role] of Object.entries(roles)) env[key] = roleKey(role, env.JWT_SECRET, now);
    createPrivate(envPath, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(''));
    return env;
  }

  const env = parseEnv(text);
  const browserKey = env.NEXT_PUBLIC_KLIPY_API_KEY;
  if (browserKey && Object.entries(env).some(([name, value]) => name !== 'NEXT_PUBLIC_KLIPY_API_KEY' && value === browserKey)) {
    fail('NEXT_PUBLIC_KLIPY_API_KEY', 'Use a separate public browser key.');
  }
  for (const [key, value] of Object.entries(addresses)) {
    if (env[key] !== value) fail(key, 'Restore the local address from docs/self-hosting.md.');
  }
  for (const key of secretFields) {
    if (!/^[a-f0-9]{64}$/i.test(env[key])) fail(key, `Restore the original 32-byte hex value from your ${envPath} backup.`);
  }
  for (const [key, role] of Object.entries(roles)) {
    let iat;
    try {
      iat = JSON.parse(Buffer.from(env[key].split('.')[1], 'base64url').toString()).iat;
    } catch { /* Treat malformed input like any other invalid key. */ }
    if (!Number.isSafeInteger(iat) || iat > now || iat + lifetime <= now || env[key] !== roleKey(role, env.JWT_SECRET, iat)) {
      fail(key, `Restore the matching ${key} and JWT_SECRET from your ${envPath} backup.`);
    }
  }
  return env;
}
