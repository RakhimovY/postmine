

const HERO_PATH = '/landing/hero-home-desktop';

let settled = false;
const waiters = new Set<() => void>();

function settle() {
  if (settled) return;
  settled = true;
  for (const wake of waiters) wake();
  waiters.clear();
}

export function markFirstScreenSettled() {
  settle();
}

/** Calls `wake` once the first screen has settled (immediately if it already has). Returns the cancel. */
export function onFirstScreenSettled(wake: () => void): () => void {
  if (settled) {
    wake();
    return () => {};
  }
  waiters.add(wake);
  return () => {
    waiters.delete(wake);
  };
}

if (typeof window !== 'undefined') {
  if (document.readyState === 'complete') settle();
  else window.addEventListener('load', settle, { once: true });
  if ('PerformanceObserver' in window) {
    // A resource entry is queued when the screenshot response has ended.
    const observer = new PerformanceObserver((list) => {
      if (list.getEntries().some((entry) => entry.name.includes(HERO_PATH))) settle();
    });
    observer.observe({ type: 'resource', buffered: true });
  }
}
