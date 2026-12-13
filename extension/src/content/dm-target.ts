import { insertAtCaret } from '../../../src/components/dash/composer/dictation/insert-at-caret';

 
const DM_INPUT = '[data-testid="dm-composer-input-container"] textarea[data-testid="dm-composer-textarea"]';
const DM_PAGE = /^\/i\/chat(\/|$)/;

 
export function onDmPage(pathname: string): boolean {
  return DM_PAGE.test(pathname);
}

 
export function openShadowRoots(root: ParentNode): ShadowRoot[] {
  const roots: ShadowRoot[] = [];
  for (const element of root.querySelectorAll('*')) {
    if (element.shadowRoot) roots.push(element.shadowRoot, ...openShadowRoots(element.shadowRoot));
  }
  return roots;
}

/** The DM composer textarea among the given roots (the document first, then its open shadow roots), else null. */
export function dmComposerInput(roots: ParentNode[]): HTMLTextAreaElement | null {
  for (const root of roots) {
    const input = root.querySelector<HTMLTextAreaElement>(DM_INPUT);
    if (input) return input;
  }
  return null;
}



export function placeDmHost(input: HTMLTextAreaElement, host: Element): boolean {
  const container = input.closest('[data-testid="dm-composer-input-container"]');
  for (let el: Element | null = input; el && el !== container; el = el.parentElement) {
    const parent = el.parentElement;
    if (!parent) break;
    const group = Array.from(parent.children).find((child) => child !== host && !child.contains(input));
    if (!group) continue;
    if (host.parentElement !== parent || host.nextElementSibling !== group) parent.insertBefore(host, group);
    return true;
  }
  return false;
}

/**
 * Writes the draft and moves the caret. The value goes through the native setter and an input event follows, so X's React state
 * sees the change (a plain assignment would be invisible to it).
 */
export function writeDraft(input: HTMLTextAreaElement, value: string, caret: number): void {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setValue.call(input, value);
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

 
export function insertDictatedDm(input: HTMLTextAreaElement, text: string): void {
  const next = insertAtCaret(input.value, { start: input.selectionStart, end: input.selectionEnd }, text);
  writeDraft(input, next.value, next.caret);
}
