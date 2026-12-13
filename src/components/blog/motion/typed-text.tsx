import type { CSSProperties } from 'react';
import styles from '../blog.module.css';
import { TypeLine } from './typed';

/** A typed line: one span per character inside a TypeLine. Inside a TypeGroup, delayMs sets its place in the sequence. */
export function TypedText({
  text,
  as = 'span',
  className,
  capMs,
  charMs,
  delayMs,
}: {
  text: string;
  as?: 'span' | 'p';
  className?: string;
  capMs?: number;
  charMs?: number;
  delayMs?: number;
}) {
  const chars = [...text];
  return (
    <TypeLine as={as} className={className} length={chars.length} capMs={capMs} charMs={charMs} delayMs={delayMs}>
      {chars.map((char, index) => (
        <span key={index} className={styles.typeChar} style={{ '--i': index } as CSSProperties}>
          {char}
        </span>
      ))}
    </TypeLine>
  );
}

/** The Typed block (MDX): an example text in a card, typed once when it enters view. */
export function Typed({ children }: { children: string }) {
  return (
    <div className={styles.typed} data-blog-block="typed">
      <TypedText text={children} as="p" />
    </div>
  );
}
