


const MUTE_STORAGE_KEY = 'pm_runner_muted';

/** Read the persisted mute preference. Storage failures read as unmuted. */
export function readRunnerMuted(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    const s = storage ?? (typeof localStorage === 'undefined' ? null : localStorage);
    return s ? s.getItem(MUTE_STORAGE_KEY) === '1' : false;
  } catch {
    return false;
  }
}

/** Persist the mute preference. Failures are silent (it just isn't remembered). */
export function saveRunnerMuted(muted: boolean, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const s = storage ?? (typeof localStorage === 'undefined' ? null : localStorage);
    s?.setItem(MUTE_STORAGE_KEY, muted ? '1' : '0');
  } catch {
    /* private mode / quota - the preference just isn't remembered */
  }
}
