 
const SELECTION_WAIT_MS = 200;

function nextFrame(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  requestAnimationFrame(() => resolve());
  return promise;
}

 
function cancelled(): Error {
  return new Error('reply_write_cancelled');
}

/**
 * Selects the editor's contents, then resolves once the page has observed that selection: the first selectionchange, then one
 * frame, and never later than SELECTION_WAIT_MS.
 */
function selectContents(input: HTMLElement): Promise<void> {
  input.focus();
  const range = document.createRange();
  range.selectNodeContents(input);
  const selection = window.getSelection();
  selection?.removeAllRanges(); selection?.addRange(range);
  const { promise, resolve } = Promise.withResolvers<void>();
  let timer = 0;
  const finish = () => { clearTimeout(timer); document.removeEventListener('selectionchange', onChange); resolve(); };
  const onChange = () => { document.removeEventListener('selectionchange', onChange); requestAnimationFrame(finish); };
  document.addEventListener('selectionchange', onChange);
  timer = window.setTimeout(finish, SELECTION_WAIT_MS);
  return promise;
}

function selectionInside(input: HTMLElement): boolean {
  const selection = window.getSelection();
  return !!selection && selection.rangeCount > 0 && input.contains(selection.anchorNode) && input.contains(selection.focusNode);
}

/**
 * The only write path. The guard and the selection are checked, and `write` runs, in one synchronous step: nothing can move
 * between the check and the mutation. A selection outside the input is selected again and waited for, once; a second escape is
 * `reply_insert_failed`. An invalidated guard is `reply_write_cancelled`, with no write.
 */
async function writeSelected(input: HTMLElement, live: () => boolean, write: () => void): Promise<void> {
  let reselected = false;
  for (;;) {
    if (!live()) throw cancelled();
    if (selectionInside(input)) {
      write();
      return;
    }
    if (reselected) throw new Error('reply_insert_failed');
    reselected = true;
    await selectContents(input);
  }
}

/** The editor's text as the reply compares it: no-break spaces as spaces, trailing newlines trimmed. */
function comparable(value: string): string {
  return value.replace(/\u00a0/g, ' ').replace(/\n+$/, '');
}

/** Draft.js owns paste; the page applies it at its own selection, which is why the selection is waited for first. */
function paste(input: HTMLElement, text: string): void {
  const data = new DataTransfer();
  data.setData('text/plain', text);
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
}

/**
 * Replaces the whole reply draft with `text` (the default; `append` keeps the older append-after-draft path). The write runs
 * only while `still()` holds and the selection is inside the input, checked in the write's own step. An invalidated guard rejects
 * with `reply_write_cancelled` and leaves the editor untouched. A paste that does not leave exactly `text` is retried once with
 * the editor's browser insertText command; still not `text` rejects with `reply_insert_failed`.
 */
export async function insertDraft(input: HTMLElement, text: string, still: () => boolean, append = false): Promise<void> {
  if (append) return appendDraft(input, text);
  const live = () => input.isConnected && still();
  if (!live()) throw cancelled();
  await selectContents(input);
  await writeSelected(input, live, () => paste(input, text));
  await nextFrame();
  if (!live()) throw cancelled();
  if (comparable(input.innerText) === comparable(text)) return;
  await selectContents(input);
  let inserted = false;
  await writeSelected(input, live, () => { inserted = document.execCommand('insertText', false, text); });
  if (!inserted) throw new Error('reply_insert_failed');
  await nextFrame();
  if (!live()) throw cancelled();
  if (comparable(input.innerText) !== comparable(text)) throw new Error('reply_insert_failed');
}

/** The append path: the text goes after the existing draft, as the first version of this module wrote it. */
async function appendDraft(input: HTMLElement, text: string): Promise<void> {
  if (!input.isConnected) throw new Error('reply_input_closed');
  const before = input.innerText;
  const payload = before ? `\n${text}` : text;
  input.focus();
  const range = document.createRange();
  range.selectNodeContents(input);
  range.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges(); selection?.addRange(range);
  paste(input, payload);
  await nextFrame();
  if (!input.isConnected) throw new Error('reply_input_closed');
  if (input.innerText !== before) return;
  if (!document.execCommand('insertText', false, payload)) throw new Error('reply_insert_failed');
  await nextFrame();
  if (!input.isConnected || input.innerText === before) throw new Error('reply_insert_failed');
}

/** Collapses the editor's caret at its end and focuses it: the paste that follows lands there when no selection sits in the input. */
function collapseAtEnd(input: HTMLElement): void {
  input.focus();
  const range = document.createRange();
  range.selectNodeContents(input);
  range.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges(); selection?.addRange(range);
}



export async function insertDictated(input: HTMLElement, text: string, still: () => boolean): Promise<void> {
  const live = () => input.isConnected && still();
  if (!live()) throw cancelled();
  if (!selectionInside(input)) collapseAtEnd(input);
  if (!selectionInside(input)) throw new Error('reply_insert_failed');
  if (!live()) throw cancelled();
  const before = comparable(input.innerText);
  paste(input, text);
  await nextFrame();
  if (!live()) throw cancelled();
  const after = comparable(input.innerText);
  if (after === before || !after.includes(comparable(text))) throw new Error('reply_insert_failed');
}
