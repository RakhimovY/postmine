import * as React from 'react';
import { cn } from '@/lib/utils';



export function PublicContainer({ as: Tag = 'div', width = 'standard', className, ...props }: {
  as?: React.ElementType;
  width?: 'standard' | 'wide' | 'flush';
  className?: string;
} & Record<string, unknown>) {
  return <Tag className={cn('wrap', width !== 'standard' && `wrap--${width}`, className)} {...props} />;
}
