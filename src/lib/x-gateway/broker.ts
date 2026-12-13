import 'server-only';
import { TWITTERAPI_API_KEY_ENV } from '@/lib/services/twitterapi-replies';

/** Operator target files contain DB credentials only; provider keys remain broker-owned memory. */
export interface XProviderBrokerAdapter { restore(): void }
export function captureXProviderBroker(targetEnv: Readonly<Record<string, string | undefined>>): XProviderBrokerAdapter {
  if (TWITTERAPI_API_KEY_ENV in targetEnv) throw new Error('provider_keys_must_use_broker');
  const key = process.env[TWITTERAPI_API_KEY_ENV];
  return { restore() { if (key) process.env[TWITTERAPI_API_KEY_ENV] = key; } };
}
