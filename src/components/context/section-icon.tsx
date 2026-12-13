import type { LucideIcon } from 'lucide-react';
import styles from './onboarding-context.module.css';

/** Mock `p-2 rounded-lg` accent tile shared by every Context section header. */
export function SectionIcon({ icon: Icon }: { icon: LucideIcon }) {
  return <div className={styles.iconTile} data-ctx-icon aria-hidden="true"><Icon size={20} strokeWidth={1.5} /></div>;
}
