import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';



export function EmptyState({
  icon,
  title,
  description,
  action,
  tone = 'neutral',
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  tone?: 'neutral' | 'error';
  className?: string;
}) {
  return (
    <div className={cn('pm-empty-state pm-appear', className)} data-tone={tone}>
      {icon ? <span className="pm-empty-state-icon" aria-hidden="true">{icon}</span> : null}
      <p className="pm-empty-state-title">{title}</p>
      {description ? <p className="pm-empty-state-body">{description}</p> : null}
      {action ? <div className="pm-empty-state-action">{action}</div> : null}
    </div>
  );
}
