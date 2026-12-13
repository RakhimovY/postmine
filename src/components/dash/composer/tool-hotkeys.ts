

export type HotkeyTool = 'dictate' | 'generate' | 'improve';
/** Apple devices: ⌘ is the Mod key there, and the dictate chord is ⌥+Shift+Space. */
const APPLE = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
export function toolForHotkey(event: KeyboardEvent): HotkeyTool | null {
  if (event.repeat) return null;
  const dictateChord = APPLE ? event.altKey && !event.metaKey && !event.ctrlKey : event.ctrlKey && !event.altKey && !event.metaKey;
  if (event.code === 'Space' && event.shiftKey && dictateChord) return 'dictate';
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return null;
  if (event.code === 'KeyJ' && !event.shiftKey) return 'generate';
  if (event.code === 'KeyK' && !event.shiftKey) return 'improve';
  return null;
}

/** Presses the tool of the editor that holds the focus: within the nearest ancestor of the focus that holds any tool row. */
function onKey(event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  const tool = toolForHotkey(event);
  const active = document.activeElement;
  if (!tool || !active || !active.closest('textarea, input, [contenteditable="true"]')) return;
  let node = active.parentElement;
  while (node && !node.querySelector('[data-composer-tool]')) node = node.parentElement;
  const button = node?.querySelector<HTMLButtonElement>(`[data-composer-tool="${tool}"]`);
  if (!button) return;
  event.preventDefault();
  if (!button.disabled) button.click();
}

let installed = false;
/** One document listener for every mounted tool row; idempotent. */
export function installToolHotkeys() {
  if (installed || typeof document === 'undefined') return;
  installed = true;
  document.addEventListener('keydown', onKey);
}

/** The modifier's name in a hint: ⌘ on Apple devices, Ctrl elsewhere. */
export const MOD_LABEL = APPLE ? '⌘' : 'Ctrl';
/** The dictate shortcut in a hint: ⌥+Shift+Space on Apple devices (Cmd+Shift+Space is macOS's input-source reverse), Ctrl+Shift+Space elsewhere. */
export const DICTATE_KEYS = APPLE ? '⌥+Shift+Space' : 'Ctrl+Shift+Space';
