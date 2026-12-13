'use client';

import { useEffect, useState, type RefObject } from 'react';

 
const ARM_MS = 4000;



export function useArmConfirm(ref: RefObject<HTMLElement | null>, onConfirm: () => void, onArm?: () => void) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const disarm = () => setArmed(false);
    const timer = window.setTimeout(disarm, ARM_MS);
    const onPress = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) disarm(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') disarm(); };
    document.addEventListener('pointerdown', onPress);
    document.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointerdown', onPress);
      document.removeEventListener('keydown', onKey);
    };
  }, [armed, ref]);
  const press = () => {
    if (!armed) {
      setArmed(true);
      onArm?.();
      return;
    }
    setArmed(false);
    onConfirm();
  };
  return { armed, press };
}
