import type { CSSProperties } from 'react';

import { cn } from '@/lib/utils';
import styles from './skeleton.module.css';



export function Skeleton({
  className,
  width,
  height,
  radius,
  style,
}: {
  className?: string;
  width?: CSSProperties['width'];
  height?: CSSProperties['height'];
  radius?: CSSProperties['borderRadius'];
  style?: CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn('skel pm-skeleton', styles.bar, className)}
      style={{ width, height, borderRadius: radius, ...style }}
    />
  );
}


