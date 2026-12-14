import { constants, lstatSync, writeFileSync } from 'node:fs';
import { ConfigError, createPrivate, envPath, fail, loadConfig, readPrivate } from './config.mjs';

const extensionPath = 'extension/config.local.json';

function setup() {
  if (!lstatSync('extension', { throwIfNoEntry: false })?.isDirectory()) {
    fail('extension', 'Use the repository root with its original extension directory.');
  }
  const text = readPrivate(envPath);
  const existing = readPrivate(extensionPath);
  if (text === null && existing !== null) fail(envPath, 'Restore the matching backup or start in a clean checkout.');
  const env = loadConfig(text);
  const config = {
    websiteOrigin: env.NEXT_PUBLIC_ORIGIN,
    supabaseOrigin: env.NEXT_PUBLIC_SUPABASE_URL,
    anonKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  };
  const klipyApiKey = env.NEXT_PUBLIC_KLIPY_API_KEY;
  const output = JSON.stringify({ ...config, klipyApiKey }, null, 2) + '\n';
  if (existing === null) {
    createPrivate(extensionPath, output);
  } else {
    const fix = `Move ${extensionPath} aside to recreate it from ${envPath}.`;
    let parsed;
    try { parsed = JSON.parse(existing); } catch { fail(extensionPath, fix); }
    for (const [key, value] of Object.entries(config)) {
      if (parsed?.[key] !== value) fail(`${extensionPath} ${key}`, fix);
    }
    if (Object.keys(parsed).some((key) => key !== 'klipyApiKey' && !Object.hasOwn(config, key))) fail(extensionPath, fix);
    if (parsed.klipyApiKey !== klipyApiKey) {
      writeFileSync(extensionPath, output, { flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW });
    }
  }
}

try {
  setup();
  console.log('Local configuration ready. Keep both files private.');
} catch (error) {
  const message = error instanceof ConfigError ? error.message : `Check read and write access to ${envPath} and ${extensionPath}.`;
  console.error(`${message} Then rerun pnpm selfhost:setup.`);
  process.exit(1);
}
