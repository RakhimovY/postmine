'use client';

import type { ReactNode } from 'react';
import { DashPageSlot } from '../dash-app-shell';
import styles from './engage-layout.module.css';

/**
 * One control layout for an engage page: an optional paste row and scrolling information stay in the page flow, and the
 * toolbar is rendered into the shared DashPage toolbar row, the page's one sticky row (CHANGE 38).
 */
export function EngageStickyGroup({ paste, scrollAway, children }: { paste?: ReactNode; scrollAway?: ReactNode; children: ReactNode }) {
  if (!paste && !scrollAway && !children) return null;
  return <div className={styles.flow} data-engage-controls>
    {paste ? <div className={styles.pasteRow} data-engage-paste>{paste}</div> : null}
    {scrollAway ? <div className={styles.scrollAway}>{scrollAway}</div> : null}
    {children ? <DashPageSlot name="toolbar">{children}</DashPageSlot> : null}
  </div>;
}
