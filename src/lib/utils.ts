import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/** Shared class composer required by the vendored shadcn/AI Elements sources. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
