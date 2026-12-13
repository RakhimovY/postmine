import type { ReactNode } from 'react';

/**
 * The landing pill badge: a round icon disc and a short label (`.rbp-hero-badge*` in globals.css).
 * Used by the hero ("Your X growth workspace").
 */
export function LandingBadge({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <div className="rbp-hero-badge">
      <span className="rbp-hero-badge__icon">{icon}</span>
      <span className="rbp-hero-badge__label">{label}</span>
    </div>
  );
}
