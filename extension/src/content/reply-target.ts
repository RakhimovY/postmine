export type ReplyParent = { postId: string; postText: string; authorHandle: string; authorName?: string; quotedText?: string };


export type ComposeTarget = { kind: 'reply' | 'post'; input: HTMLElement; sendButton: HTMLElement; mountBefore: HTMLElement; identity: string; parent: ReplyParent | null };

export const POST_IDENTITY = 'compose';
const POST_LABELS: readonly string[] = ['Post', 'Post all'];
/** The page regions a composer owner never is or contains: X's main region, its timeline column and cells. */
const COLUMN_EDGE = 'main, [data-testid="primaryColumn"], [data-testid="cellInnerDiv"]';
const COMPOSE_PATH = '/compose/post';
const ARTICLE = 'article[data-testid="tweet"]';
const EDITOR = '[contenteditable="true"][data-testid^="tweetTextarea_"]';
const WHITESPACE = /\s+/g;
 
const TIME_ADDRESS = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/history)?$/;

function timeAddress(article: HTMLElement): { postId: string; authorHandle: string } | null {
  const link = article.querySelector<HTMLAnchorElement>('a:has(time)');
  if (!link || link.origin !== 'https://x.com') return null;
  const address = TIME_ADDRESS.exec(link.pathname);
  return address ? { postId: address[2]!, authorHandle: address[1]! } : null;
}

 
const MEDIA = '[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="videoComponent"]';

export function readReplyArticle(article: HTMLElement): ReplyParent | null {
  const address = timeAddress(article);
  const tweetText = article.querySelector<HTMLElement>('[data-testid="tweetText"]')?.innerText.trim();
  if (!address || (!tweetText && !article.querySelector(MEDIA))) return null;
  const authorName = article.querySelector<HTMLElement>('[data-testid="User-Name"] a span')?.innerText.trim();
  return { ...address, postText: tweetText ?? '', ...(authorName ? { authorName } : {}) };
}

 
export type ReplyClick = { parent: ReplyParent; segments: string[] };

/** The text outside links, in document order: each `<a>` ends a segment and its own text is not one. Image alt text is not text. */
function textSegments(text: HTMLElement): string[] {
  const segments: string[] = [];
  let current = '';
  const flush = () => {
    const segment = current.replace(WHITESPACE, '');
    if (segment) segments.push(segment);
    current = '';
  };
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) current += child.textContent ?? '';
      else if (child instanceof Element) {
        if (child.tagName === 'A') flush();
        else walk(child);
      }
    }
  };
  walk(text);
  flush();
  return segments;
}

export function readReplyClick(article: HTMLElement): ReplyClick | null {
  const parent = readReplyArticle(article);
  const text = article.querySelector<HTMLElement>('[data-testid="tweetText"]');
  const segments = text ? textSegments(text) : [];
  return parent && (segments.length > 0 || !text) ? { parent, segments } : null;
}



function matchesClick(article: HTMLElement, click: ReplyClick): boolean {
  // A media-only click has no text segments: its dialog must show no text, so a dialog of another text post never binds to it.
  if (click.segments.length === 0 && article.querySelector('[data-testid="tweetText"]')) return false;
  const haystack = (article.querySelector<HTMLElement>('[data-testid="tweetText"]')?.textContent ?? '').replace(WHITESPACE, '');
  let cursor = 0;
  for (const segment of click.segments) {
    const at = haystack.indexOf(segment, cursor);
    if (at < 0) return false;
    cursor = at + segment.length;
  }
  const shown = /@([A-Za-z0-9_]{1,15})/.exec(article.querySelector<HTMLElement>('[data-testid="User-Name"]')?.textContent ?? '')?.[1];
  return shown === undefined || shown === click.parent.authorHandle;
}

 
export type ReplyContext = {
  /** A Reply click records its article as pending; a newer click replaces it, and an unreadable article clears it. */
  click(article: HTMLElement | null): void;
  /** Every discovery pass: the first reply dialog that appears consumes the pending click; closing a dialog or leaving /compose/post drops it. */
  sync(): void;
  /** The click bound to this reply dialog element, or null. */
  boundClick(dialog: Element): ReplyClick | null;
};

export function createReplyContext(): ReplyContext {
  let pending: ReplyClick | null = null;
  let pathname = location.pathname;
  // Every `[role="dialog"]` element seen since it opened: its lifetime, not its reply content, decides when its binding ends.
  let tracked: { dialog: Element; click: ReplyClick | null; consumed: boolean }[] = [];
  return {
    click(article) {
      pending = article ? readReplyClick(article) : null;
    },
    sync() {
      if (location.pathname !== pathname) {
        pathname = location.pathname;
        if (pathname !== COMPOSE_PATH) pending = null;
      }
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
      // Closes first, always: a tracked dialog gone from the document (any X dialog) clears the pending click and drops its binding, so an
      // appearance in this same pass finds no click to consume (it fails closed; the user re-clicks Reply).
      if (tracked.some((entry) => !dialogs.includes(entry.dialog))) {
        pending = null;
        tracked = tracked.filter((entry) => dialogs.includes(entry.dialog));
      }
      // The innermost dialog of each reply editor is the element admission reads (`input.closest('[role="dialog"]')`).
      const replyDialogs = [...new Set(Array.from(document.querySelectorAll(EDITOR), (editor) => editor.closest('[role="dialog"]')))]
        .filter((dialog): dialog is Element => dialog !== null && dialog.querySelector(ARTICLE) !== null);
      for (const dialog of dialogs) {
        if (!tracked.some((entry) => entry.dialog === dialog)) tracked.push({ dialog, click: null, consumed: false });
      }
      // Then appearances: the first reply dialog that is not yet consumed takes the pending click (null if a close came first).
      for (const entry of tracked) {
        if (entry.consumed || !replyDialogs.includes(entry.dialog)) continue;
        const click = pending;
        pending = null;
        entry.consumed = true;
        const linked = Boolean(entry.dialog.querySelector(ARTICLE)?.querySelector('a:has(time)'));
        entry.click = click && !linked ? click : null;
      }
    },
    boundClick: (dialog) => tracked.find((entry) => entry.dialog === dialog)?.click ?? null,
  };
}

function labelOf(button: HTMLElement): string {
  return button.textContent?.trim() ?? '';
}

/**
 * `modalOpen`: the Engage consent modal marks the page aria-hidden (Base UI), which would hide X's toolbar from this check. While
 * the modal is open only `hidden` counts as hidden; every other mount validity check runs unchanged.
 */
function hasReplyToolbar(input: HTMLElement, sendButton: HTMLElement, modalOpen: boolean): boolean {
  // The collapsed placeholder has only Reply; an expanded row has media/GIF/emoji controls.
  for (let row = sendButton.parentElement; row && !row.contains(input); row = row.parentElement) {
    for (const control of row.querySelectorAll<HTMLElement>('button, [role="button"]')) {
      if (control !== sendButton && !sendButton.contains(control) && !control.contains(sendButton)
        && !control.closest(modalOpen ? '[hidden]' : '[hidden], [aria-hidden="true"]')) return true;
    }
  }
  return false;
}

function replyRowAnchor(input: HTMLElement, sendButton: HTMLElement): HTMLElement | null {
  for (let anchor = sendButton; anchor.parentElement && !anchor.parentElement.contains(input); anchor = anchor.parentElement) {
    const layout = getComputedStyle(anchor.parentElement);
    if ((layout.display === 'flex' || layout.display === 'inline-flex') && layout.flexDirection === 'row') return anchor;
  }
  return null;
}

 
function boundParent(article: HTMLElement, dialog: Element | null, replies: ReplyContext | null): ReplyParent | null {
  const click = dialog && replies ? replies.boundClick(dialog) : null;
  return click && !article.querySelector('a:has(time)') && matchesClick(article, click) ? click.parent : null;
}

/** The reply box rule: a Reply button, a parent article, and an expanded toolbar. The parent is the article's time link or the bound click. */
function readReply(input: HTMLElement, replies: ReplyContext | null, options: { modalOpen: boolean }): ComposeTarget | null {
  let toolbarScope = input.parentElement;
  let sendButton: HTMLElement | null = null;
  while (toolbarScope && toolbarScope !== document.body) {
    sendButton = toolbarScope.querySelector<HTMLElement>('[data-testid="tweetButtonInline"], [data-testid="tweetButton"]');
    if (sendButton) break;
    toolbarScope = toolbarScope.parentElement;
  }
  if (!sendButton || labelOf(sendButton) !== 'Reply') return null;
  if (!hasReplyToolbar(input, sendButton, options.modalOpen)) return null;
  const mountBefore = replyRowAnchor(input, sendButton);
  if (!mountBefore) return null;
  const dialog = input.closest('[role="dialog"]');
  let article = dialog?.querySelector<HTMLElement>('article[data-testid="tweet"]') ?? input.closest<HTMLElement>('article[data-testid="tweet"]');
  if (!article && !dialog) {
    const current = /^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1];
    if (!current) return null;
    article = Array.from(document.querySelectorAll<HTMLElement>('main article[data-testid="tweet"]')).find((item) =>
      timeAddress(item)?.postId === current) ?? null;
  }
  if (!article) return null;
  const parent = readReplyArticle(article) ?? boundParent(article, dialog, replies);
  return parent ? { kind: 'reply', input, sendButton, mountBefore, identity: parent.postId, parent } : null;
}

 
function postTarget(input: HTMLElement, sendButton: HTMLElement): ComposeTarget | null {
  const mountBefore = replyRowAnchor(input, sendButton);
  return mountBefore ? { kind: 'post', input, sendButton, mountBefore, identity: POST_IDENTITY, parent: null } : null;
}



function dialogPost(input: HTMLElement, dialog: HTMLElement): ComposeTarget | null {
  const buttons = dialog.querySelectorAll<HTMLElement>('[data-testid="tweetButton"]');
  const owned = dialog.querySelectorAll<HTMLElement>('[data-testid="toolBar"] [data-testid="tweetButton"]');
  if (buttons.length !== 1 || owned.length !== 1 || !POST_LABELS.includes(labelOf(buttons[0]!))) return null;
  return postTarget(input, buttons[0]!);
}



function homePost(input: HTMLElement): ComposeTarget | null {
  const index = /^tweetTextarea_(\d+)$/.exec(input.dataset.testid ?? '')?.[1];
  if (index === undefined) return null;
  let owner: HTMLElement | null = null;
  for (let scope = input.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
    if (scope.querySelector('[data-testid="toolBar"]')) { owner = scope; break; }
  }
  if (!owner || owner.matches(COLUMN_EDGE) || owner.querySelector(`${COLUMN_EDGE}, article`)) return null;
  if (owner.children.length !== 2) return null;
  const [editorBranch, toolbarBranch] = Array.from(owner.children);
  if (!editorBranch!.contains(input) || toolbarBranch!.contains(input)) return null;
  if (!editorBranch!.querySelector(`[data-testid="tweetTextarea_${index}_label"]`)) return null;
  const toolbars = toolbarBranch!.querySelectorAll<HTMLElement>('[data-testid="toolBar"]');
  if (toolbars.length !== 1 || !toolbars[0]!.querySelector('[data-testid="fileInput"]')) return null;
  const editors = owner.querySelectorAll('[contenteditable="true"][data-testid^="tweetTextarea_"]');
  if (editors.length !== 1 || editors[0] !== input) return null;
  const sends = owner.querySelectorAll<HTMLElement>('[data-testid="tweetButtonInline"]');
  if (sends.length !== 1 || !toolbars[0]!.contains(sends[0]!) || labelOf(sends[0]!) !== 'Post') return null;
  return postTarget(input, sends[0]!);
}



function readPostTarget(input: HTMLElement): ComposeTarget | null {
  if (input.closest('article')) return null;
  const dialog = input.closest<HTMLElement>('[role="dialog"]');
  return dialog ? dialogPost(input, dialog) : homePost(input);
}

/** Standalone Post/quote inputs have no reply parent: they admit only the Improve control through readPostTarget. */
export function readReplyTarget(input: HTMLElement, replies: ReplyContext | null, options: { modalOpen: boolean }): ComposeTarget | null {
  return readReply(input, replies, options) ?? readPostTarget(input);
}



export function liveComposer(target: ComposeTarget, modalOpen: boolean): boolean {
  if (target.kind === 'reply') return true;
  const { input, sendButton } = target;
  if (!input.isConnected || !sendButton.isConnected || input.getClientRects().length === 0) return false;
  for (let node: Element | null = input; node; node = node.parentElement) {
    if (node.hasAttribute('hidden') || (node.getAttribute('aria-hidden') === 'true' && !modalOpen)) return false;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}
