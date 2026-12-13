import * as React from 'react';
import { cn } from '@/lib/utils';
import styles from './field.module.css';

/**
 * Multi-line text field: the product `.textarea` (globals.css) with the phone size (44px minimum, 16px text).
 * `variant="panel"` is the Context card field skin (surface fill, body type, 8px radius, no resize, 120px minimum);
 * `tall` raises the minimum to 160px. All are the shared primitive's own variants, so Context fields carry no feature skin.
 * Overflowing text always shows the thin visible scrollbar (DESIGN.md text-field rule, `data-scrollbar="visible"`).
 */
type TextareaProps = React.ComponentProps<'textarea'> & { variant?: 'default' | 'panel'; tall?: boolean };

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ className, variant = 'default', tall = false, ...props }, ref) {
  return <textarea ref={ref} data-scrollbar="visible" className={cn('textarea', styles.textarea, variant === 'panel' && styles.panel, tall && styles.tall, className)} {...props} />;
});
