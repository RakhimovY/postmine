'use client';




import { useEffect } from 'react';
import { installClientErrorListeners } from '@/lib/telemetry/client-reporter';

export function ClientErrorReporter() {
  useEffect(() => installClientErrorListeners(), []);
  return null;
}
