'use client';

import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import styles from './blog.module.css';
import { prefersReducedMotion } from './motion/use-reveal';

export type TocItem = { id: string; text: string };

/** Table of contents: scroll-spy on the H2s, smooth scroll on click (the H2 carries the header offset). */
export function Toc({ items, label }: { items: TocItem[]; label: string }) {
  const [active, setActive] = useState<string | undefined>(items[0]?.id);
  const nav = useRef<HTMLElement>(null);

  useEffect(() => {
    const headings = items
      .map((item) => document.getElementById(item.id))
      .filter((element): element is HTMLElement => element !== null);
    // The active item is the last heading whose top has passed the header line (the sticky header offset).
    const update = () => {
      const line = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--public-header-offset')) || 0;
      let current = headings[0]?.id;
      for (const heading of headings) if (heading.getBoundingClientRect().top <= line) current = heading.id;
      setActive(current);
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [items]);

  // Keep the active item in view by scrolling the TOC list only. scrollIntoView would also scroll the
  // window, which pushed the article head under the header on load.
  useEffect(() => {
    const list = nav.current;
    const item = list?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!list || !item) return;
    const box = list.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < box.top) list.scrollTop -= box.top - row.top;
    else if (row.bottom > box.bottom) list.scrollTop += row.bottom - box.bottom;
  }, [active]);

  const jump = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
    const target = document.getElementById(id);
    if (!target) return;
    event.preventDefault();
    const reduce = prefersReducedMotion();
    target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    history.replaceState(null, '', `#${id}`);
  };

  return (
    <nav ref={nav} className={styles.tocNav} aria-label={label}>
      <ol className={styles.tocList}>
        {items.map((item, index) => (
          <li key={item.id} style={{ '--i': index } as CSSProperties}>
            <a
              className={styles.tocLink}
              href={`#${item.id}`}
              onClick={(event) => jump(event, item.id)}
              aria-current={item.id === active ? 'location' : undefined}
            >
              {item.text}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );
}
