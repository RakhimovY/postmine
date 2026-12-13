


export type Social = {
  id: string;
  url: string;
  label: string;
};

/** Founder socials, ported verbatim from landing-chrome.jsx SOCIALS. */
export const SOCIALS: readonly Social[] = [
  { id: 'github', url: 'https://github.com/RakhimovY', label: 'GitHub' },
  { id: 'x', url: 'https://x.com/buildwithyerke', label: 'X' },
  { id: 'linkedin', url: 'https://www.linkedin.com/in/rakhimov-yerkebulan/', label: 'LinkedIn' },
  { id: 'reddit', url: 'https://www.reddit.com/user/y3rk3/', label: 'Reddit' },
] as const;
