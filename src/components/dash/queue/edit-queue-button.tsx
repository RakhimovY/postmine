'use client';

import { FilePen } from 'lucide-react';
import { Button, type ButtonProps } from '@/components/ui/button';

/**
 * The one Edit Queue action (D16): the composer header and the Queue toolbar render this button, so the look, the icon and
 * the label are one thing. Primary, small (Button S), the pen icon leads. On a phone the hit area grows to the touch target.
 */
export function EditQueueButton({ label, className, ...props }: Omit<ButtonProps, 'variant' | 'size' | 'children'> & { label: string }) {
  return <Button variant="primary" size="S" className={className} {...props}>
    <FilePen size={16} aria-hidden="true" />
    <span>{label}</span>
  </Button>;
}
