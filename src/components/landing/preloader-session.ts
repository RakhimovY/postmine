


export const PRELOADER_SESSION_KEY = 'pm_landing_intro_seen';
export const PRELOADER_SEEN_ATTRIBUTE = 'data-pm-intro';

/** Fixed string, no interpolated user data. Only reads sessionStorage and sets a marker attribute. */
export const PRELOADER_PREPAINT_SCRIPT =
  `(function(){try{if(sessionStorage.getItem('${PRELOADER_SESSION_KEY}')){document.documentElement.setAttribute('${PRELOADER_SEEN_ATTRIBUTE}','seen');}}catch(e){}})();`;

/** True when this tab session already showed the curtain. Unreadable storage means "not seen". */
export function hasSeenIntro(): boolean {
  try {
    return window.sessionStorage.getItem(PRELOADER_SESSION_KEY) !== null;
  } catch {
    return false;
  }
}

/** Marks the session once the curtain starts. Unavailable storage: the curtain shows on every load. */
export function markIntroSeen(): void {
  try {
    window.sessionStorage.setItem(PRELOADER_SESSION_KEY, '1');
  } catch {
    // Storage blocked: behave as a first visit on each load (never blocks the page beyond the cap).
  }
}
