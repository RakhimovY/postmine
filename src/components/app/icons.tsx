/**
 * PostMine UI icons - ported from mockup/assets/icons.jsx
 * Lucide-style stroke icons (24x24 viewBox).
 */

interface IconProps {
  size?: number;
  style?: React.CSSProperties;
  className?: string;
  strokeWidth?: number;
}

function UI({
  size = 16,
  children,
  style,
  strokeWidth = 2,
  className,
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const IconCalendar = (p: IconProps) => (
  <UI {...p}>
    <rect x="3" y="4" width="18" height="18" rx="2" />
    <path d="M16 2v4M8 2v4M3 10h18" />
  </UI>
);


export const IconXLogo = ({ size, style, className }: IconProps) => (
  <span aria-hidden="true" className={className}
    style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
      width: size, height: size, fontSize: size, lineHeight: 1, ...style }}>X</span>
);

/** The GitHub mark. Source: primer/octicons icons/mark-github-16.svg (MIT, github.com/primer/octicons), copied 2026-12-14. */
export const IconGithub = ({ size = 16, style, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" focusable="false"
    className={className} style={{ flexShrink: 0, ...style }}>
    <path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656" />
  </svg>
);

export const IconCopy = (p: IconProps) => (
  <UI {...p}>
    <rect x="8" y="8" width="14" height="14" rx="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </UI>
);

export const IconDownload = (p: IconProps) => (
  <UI {...p}>
    <path d="M12 3v12M7 10l5 5 5-5" />
    <path d="M4 19h16" />
  </UI>
);



export const IconChevronD = (p: IconProps) => (
  <UI {...p}>
    <path d="m6 9 6 6 6-6" />
  </UI>
);

export const IconClose = (p: IconProps) => (
  <UI {...p}>
    <path d="M18 6 6 18M6 6l12 12" />
  </UI>
);

// W13: archive box (the Агенты column's archive-mode toggle).

// W13: restore / un-dismiss - «Вернуть» an archived opportunity. W16: the canonical lucide
// `rotate-ccw` glyph (founder QA: the earlier hand-drawn arrow read as "self-made / ugly").
export const IconRestore = (p: IconProps) => (
  <UI {...p}>
    <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
    <path d="M3 3v5h5" />
  </UI>
);


export const IconBarChart = (p: IconProps) => (
  <UI {...p}>
    <path d="M3 3v18h18" />
    <rect x="7" y="11" width="3" height="7" />
    <rect x="12" y="6" width="3" height="12" />
    <rect x="17" y="13" width="3" height="5" />
  </UI>
);



export const IconCheck = (p: IconProps) => (
  <UI {...p}>
    <path d="M20 6 9 17l-5-5" />
  </UI>
);

export const IconAlert = (p: IconProps) => (
  <UI {...p}>
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01" />
  </UI>
);






export const IconExternal = (p: IconProps) => (
  <UI {...p}>
    <path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
  </UI>
);

export const IconRefresh = (p: IconProps) => (
  <UI {...p}>
    <path d="M3 12a9 9 0 0 1 15-6.7L21 8M21 12a9 9 0 0 1-15 6.7L3 16" />
    <path d="M21 3v5h-5M3 21v-5h5" />
  </UI>
);

export const IconSparkle = (p: IconProps) => (
  <UI {...p}>
    <path d="M12 3v3M12 18v3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M3 12h3M18 12h3M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1" />
    <circle cx="12" cy="12" r="2.5" />
  </UI>
);






export const IconMessage = (p: IconProps) => (
  <UI {...p}>
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </UI>
);

export const IconChevronL = (p: IconProps) => (
  <UI {...p}>
    <path d="m15 18-6-6 6-6" />
  </UI>
);

export const IconChevronR = (p: IconProps) => (
  <UI {...p}>
    <path d="m9 18 6-6-6-6" />
  </UI>
);

export const IconArrowR = (p: IconProps) => (
  <UI {...p}>
    <path d="M5 12h14M12 5l7 7-7 7" />
  </UI>
);

export const IconGlobe = (p: IconProps) => (
  <UI {...p}>
    <circle cx="12" cy="12" r="10" />
    <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
  </UI>
);






 
// Reply uses IconMessage and views use IconBarChart (already defined above);
// these add the repost glyph, the like heart, and the verified seal-check.



/** Seal-check (Lucide badge-check): the author-verified badge, rendered in --accent. */
export const IconVerified = (p: IconProps) => (
  <UI {...p}>
    <path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z" />
    <path d="m9 12 2 2 4-4" />
  </UI>
);

/** Bookmark (Feather v4.29.2, MIT): the X engagement row's bookmark glyph - DISPLAY-ONLY, not an action. */
export const IconBookmark = (p: IconProps) => (
  <UI {...p}>
    <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
  </UI>
);
