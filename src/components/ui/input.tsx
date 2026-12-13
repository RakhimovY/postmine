import * as React from 'react';
import { cn } from '@/lib/utils';
import styles from './field.module.css';

type InputProps = Omit<React.ComponentProps<'input'>, 'size'> & {
  size?: 'S' | 'L';
  /** An icon drawn inside the field at its leading edge (a search magnifier). The text starts after it. */
  leadingIcon?: React.ReactNode;
};

/** Single-line text field: the product `.input` (globals.css) with the phone size (44px, 16px text). `size="S"` is the Button S
 *  scale on desktop (30px, 13px text, the input radius); `size="L"` is the centred chooser field of the empty states (46px, the
 *  Feeds chooser look); phones keep the 44px field. `leadingIcon` draws an icon inside the field. */
export const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input({ className, size, leadingIcon, ...props }, ref) {
  const field = <input ref={ref} className={cn('input', styles.input, size === 'S' && styles.sizeS, size === 'L' && styles.sizeL, leadingIcon && styles.withIcon, className)} {...props} />;
  if (leadingIcon === undefined) return field;
  return <span className={styles.iconField}><span className={styles.leadingIcon} aria-hidden="true">{leadingIcon}</span>{field}</span>;
});
