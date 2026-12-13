import type { SVGProps } from 'react';

type GlyphProps = SVGProps<SVGSVGElement> & { size?: number };

/** The approved ref.js TYPEWRITER, shared by every compose launcher. */
export function TypewriterGlyph({ size = 22, ...props }: GlyphProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="dash-glyph" {...props}>
      <path d="M7 9V3.5h8l2 2V9" />
      <path d="M9.5 6h4" />
      <rect x="2.5" y="9" width="19" height="11" rx="2.5" />
      <path d="M6 13h.01M9 13h.01M12 13h.01M15 13h.01M18 13h.01M8 16.5h8" />
    </svg>
  );
}

