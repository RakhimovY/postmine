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

/** The X mark. Source: Simple Icons (CC0), copied 2026-12-28. */
export const IconX = ({ size = 16, style, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"
    className={className} style={{ flexShrink: 0, ...style }}>
    <path d="M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z" />
  </svg>
);

/** The LinkedIn mark. Source: Simple Icons (CC0), copied 2026-12-28. */
export const IconLinkedin = ({ size = 16, style, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"
    className={className} style={{ flexShrink: 0, ...style }}>
    <path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z" />
  </svg>
);

/** The Reddit mark. Source: Simple Icons (CC0), copied 2026-12-28. */
export const IconReddit = ({ size = 16, style, className }: IconProps) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"
    className={className} style={{ flexShrink: 0, ...style }}>
    <path d="M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z" />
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
