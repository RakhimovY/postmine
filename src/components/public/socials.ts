


export type Social = {
  id: 'github' | 'x' | 'linkedin' | 'reddit';
  url: string;
  label: string;
};

/** The open-source PostMine repository, and its self-hosting quick start. */
export const REPO_URL = 'https://github.com/RakhimovY/postmine';
export const SELF_HOST_URL = `${REPO_URL}#quick-start`;

/** Founder socials, ported verbatim from landing-chrome.jsx SOCIALS. The GitHub link is the repository. */
export const SOCIALS: readonly Social[] = [
  { id: 'github', url: REPO_URL, label: 'GitHub' },
  { id: 'x', url: 'https://x.com/buildwithyerke', label: 'X' },
  { id: 'linkedin', url: 'https://www.linkedin.com/in/rakhimov-yerkebulan/', label: 'LinkedIn' },
  { id: 'reddit', url: 'https://www.reddit.com/user/y3rk3/', label: 'Reddit' },
] as const;
