import type { CSSProperties, ReactNode } from 'react';

import { Skeleton } from './skeleton';
import styles from './table-state.module.css';

/**
 * The shared body of a data table while its rows load or when it has none. Render it as the `tbody`
 * under the real `thead`. Loading: three rows of text-line bars, one bar per column sized like that
 * column's real content. Empty: one muted row spanning every column, two real rows tall (no shimmer).
 */
export function TableState(props: { columns: number; state: 'loading'; widths: CSSProperties['width'][] }
  | { columns: number; state: 'empty'; children: ReactNode }) {
  if (props.state === 'empty') {
    return <tbody className={styles.body}>
      <tr className={styles.empty}><td colSpan={props.columns}>{props.children}</td></tr>
    </tbody>;
  }
  return <tbody className={styles.body} aria-hidden="true">
    {[0, 1, 2].map((row) => <tr key={row}>
      {props.widths.map((width, column) => <td key={column}><Skeleton width={width} height="1lh" radius={6} /></td>)}
    </tr>)}
  </tbody>;
}
