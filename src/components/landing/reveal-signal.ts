


type RevealWindow = Window & { __pmRevealed?: boolean };
const EVENT = 'pm:revealed';

/** Preloader calls this when its curtain lifts (or immediately under reduced motion). */
export function emitRevealed(): void {
  (window as RevealWindow).__pmRevealed = true;
  window.dispatchEvent(new Event(EVENT));
}

/**
 * Run `cb` once the landing is revealed: immediately if the curtain already
 * lifted, otherwise on the next curtain-lift. Returns an unsubscribe fn.
 */
export function onRevealed(cb: () => void): () => void {
  if ((window as RevealWindow).__pmRevealed) {
    cb();
    return () => {};
  }
  window.addEventListener(EVENT, cb, { once: true });
  return () => window.removeEventListener(EVENT, cb);
}
