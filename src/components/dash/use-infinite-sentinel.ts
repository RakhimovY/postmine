'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Infinite scroll for a list (no Load more). Put the returned ref on a 1px sentinel after the list: when it nears the
 * viewport (or the nearest scrolling ancestor, such as the page scroller), `onReach` loads the next page.
 *
 * The observer is re-created only when the sentinel mounts or unmounts and when `armKey` changes (a loaded page). A
 * sentinel that stays in view after a FAILED page is not re-armed, so a failing request is never retried in a loop; the
 * next scroll-away-and-back re-triggers it. `enabled` gates `onReach` without re-arming.
 */
export function useInfiniteSentinel<T extends HTMLElement>(enabled: boolean, onReach: () => void, armKey: unknown): (node: T | null) => void {
  const [node, setNode] = useState<T | null>(null);
  const enabledRef = useRef(enabled);
  const reach = useRef(onReach);
  useEffect(() => { enabledRef.current = enabled; reach.current = onReach; });
  useEffect(() => {
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (enabledRef.current && entries.some((entry) => entry.isIntersecting)) reach.current();
    }, { rootMargin: '240px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, armKey]);
  return setNode;
}
