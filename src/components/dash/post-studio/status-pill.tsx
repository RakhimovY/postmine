'use client';

import type { ReactNode } from 'react';
import styles from './post-studio.module.css';

 
export function StatusPill({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className={styles.pill} data-tone={tone}>{children}</span>;
}

 
export function StatusDot({ tone }: { tone: string }) {
  return <span className={styles.statusDot} data-tone={tone} aria-hidden="true" />;
}
