'use client';

import { useSyncExternalStore } from 'react';



const subscribe = () => () => undefined;
const readClientTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const readServerTimeZone = () => 'UTC';

export function useDisplayTimeZone(): string {
  return useSyncExternalStore(subscribe, readClientTimeZone, readServerTimeZone);
}
