'use client';

import { useRef, useState } from 'react';



export function useBusyPress<A extends unknown[]>(action: (...args: A) => unknown): { busy: boolean; press: (...args: A) => void } {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const press = (...args: A) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    void new Promise((resolve) => resolve(action(...args))).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  return { busy, press };
}
