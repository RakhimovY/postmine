'use client';

import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ActionMenu, type ActionMenuEntry } from '@/components/ui/dropdown-menu';
import { StatusDot } from './status-pill';



export function StatusFilter<T extends string>({ statuses, selected, onChange, label, allLabel, someLabel }: {
  statuses: readonly T[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
  label: (status: T) => string;
  allLabel: string;
  someLabel: (count: number) => string;
}) {
  const toggle = (status: T, on: boolean) => {
    onChange(on ? [...selected, status] : selected.filter((item) => item !== status));
  };
  const items: ActionMenuEntry[] = statuses.map((status) => ({
    id: status,
    label: label(status),
    icon: <StatusDot tone={status} />,
    checked: selected.includes(status),
    onCheckedChange: (on: boolean) => toggle(status, on),
  }));
  const text = selected.length === statuses.length ? allLabel : someLabel(selected.length);
  return <ActionMenu align="end" items={items} trigger={<Button variant="outline" size="S">{text}<ChevronDown size={14} aria-hidden="true" /></Button>} />;
}
