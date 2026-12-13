'use client';

import { CrownIcon } from '@/components/ui/crown-icon';

/** The Upgrade row of the website sidebar footer and of the extension panel's credits popover: the same nav-item markup and crown glyph; the host supplies the action. */
export function UpgradeEntry({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" className="dash-nav-item dash-upgrade" aria-label={label} onClick={onClick}>
    <span className="dash-nav-icon"><CrownIcon /></span>
    <span className="dash-nav-label">{label}</span>
  </button>;
}
