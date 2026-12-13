'use client';

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { notify } from '@/lib/toast';



export interface EngageConsent {
  accepted: boolean;
  /** Reads the server consent; true when the account is consented, here or in a newer answer. */
  recheck(): Promise<boolean>;
  /** Records the consent; true when it is recorded. A failure shows one error toast and leaves the state negative. */
  record(): Promise<boolean>;
}

const ENDPOINT = '/api/engage/consent';
const EngageConsentContext = createContext<EngageConsent | null>(null);

function acceptedAtOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('acceptedAt' in body)) return null;
  const value = body.acceptedAt;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function EngageConsentProvider({ acceptedAt, children }: { acceptedAt: string | null; children: ReactNode }) {
  const [recorded, setRecorded] = useState<string | null>(acceptedAt);
  // Monotonic: the first recorded instant is kept and never reverts, so an overlapping older negative answer cannot reopen
  // the modal after a newer acceptance (the ref answers synchronously; the state only triggers the re-render).
  const latest = useRef<string | null>(acceptedAt);
  const adopt = useCallback((value: string) => {
    latest.current ??= value;
    setRecorded(latest.current);
  }, []);
  const t = useTranslations('dashboard.engage.consent');
  const recheck = useCallback(async () => {
    const response = await fetch(ENDPOINT, { cache: 'no-store' }).catch(() => null);
    const value = response?.ok ? acceptedAtOf(await response.json().catch(() => null)) : null;
    if (value !== null) adopt(value);
    return latest.current !== null;
  }, [adopt]);
  const record = useCallback(async () => {
    const response = await fetch(ENDPOINT, { method: 'POST', cache: 'no-store' }).catch(() => null);
    const value = response?.ok ? acceptedAtOf(await response.json().catch(() => null)) : null;
    if (value !== null) {
      adopt(value);
      return true;
    }
    // Another composer may have recorded it meanwhile: the account is consented, so the failed write is not an error.
    if (latest.current !== null) return true;
    notify({ type: 'error', title: t('saveFailed') });
    return false;
  }, [adopt, t]);
  const consent = useMemo<EngageConsent>(() => ({ accepted: recorded !== null, recheck, record }), [recorded, recheck, record]);
  return <EngageConsentContext.Provider value={consent}>{children}</EngageConsentContext.Provider>;
}

export function useEngageConsent(): EngageConsent {
  const consent = useContext(EngageConsentContext);
  // A reply composer outside the provider would skip the gate silently; fail loudly instead.
  if (consent === null) throw new Error('useEngageConsent requires EngageConsentProvider');
  return consent;
}
