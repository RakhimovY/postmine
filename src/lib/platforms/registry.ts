import type { Platform, PlatformAdapter } from './types';
import { fakeAdapter } from './fake';

const realAdapters: Partial<Record<Platform, PlatformAdapter>> = {};

export function registerAdapter(platform: Platform, adapter: PlatformAdapter): void {
  realAdapters[platform] = adapter;
}

export function getAdapter(platform: Platform): PlatformAdapter {
  if (process.env.ADAPTERS_FAKE === '1') {
    return fakeAdapter(platform);
  }
  const adapter = realAdapters[platform];
  if (!adapter) {
    throw new Error('adapter not registered: ' + platform);
  }
  return adapter;
}


