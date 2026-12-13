import type { ComponentPropsWithoutRef } from 'react';
import styles from './end-line.module.css';

/** The one muted line that closes a list the reader has fully loaded (Feeds, Mentions). Same type and colour everywhere. */
export function EndLine(props: ComponentPropsWithoutRef<'p'>) {
  return <p className={styles.endLine} {...props} />;
}
