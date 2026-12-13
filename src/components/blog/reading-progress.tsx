'use client';

import { useEffect, useRef } from 'react';
import styles from './blog.module.css';

/**
 * Read progress: a 2px accent line along the inner bottom edge of the header pill, growing left to right with the
 * article's scroll. It is passed to PublicFrame as the header slot, so only article pages render it. The clip
 * wrapper matches the pill's radius and never changes the header height.
 */
export function ReadingProgress() {
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const update = () => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
      if (bar.current) bar.current.style.transform = `scaleX(${ratio})`;
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  return (
    <div className={styles.progressClip} aria-hidden="true">
      <div ref={bar} className={styles.progress} />
    </div>
  );
}
