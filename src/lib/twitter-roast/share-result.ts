/**
 * Share helpers for a COMPLETED Jev Post Audit result.
 *
 * Three bounded actions, ported from the local Codex prototype:
 *  - Post on X: open the x.com intent prefilled with the result text (no capture
 *    wait, no modal, never an automatic publication). It never touches the
 *    clipboard, so an image copied a moment ago survives until it is pasted;
 *  - Copy image: one `ClipboardItem` carrying ONLY `image/png` of the real result
 *    block. Where the image clipboard is unavailable nothing
 *    is copied and the visitor is pointed at Download image;
 *  - Download image: the same PNG saved as a file.
 *
 * Every value comes from the REAL run (handle, score, verdict label) and the
 * page the visitor is actually on - no demo strings, no synthetic hash, and no
 * new public share URL. Capture uses the vendored `public/roast-export/
 * modern-screenshot.js` (MIT, see the LICENSE beside it), loaded on demand so
 * the page weight of a visitor who never shares is unchanged.
 */

/** Marks the central result block (profile + bird + score + phone) as the capture target. */
export const ROAST_RESULT_ATTR = 'data-roast-result';

/** Marks the share row itself, so the controls never appear inside their own screenshot. */
export const ROAST_SHARE_ATTR = 'data-roast-share';

const CAPTURE_SCRIPT_SRC = '/roast-export/modern-screenshot.js';

/** Matches the page surface the audit renders on (roast.module.css `.stage` sits on `--bg`). */
const CAPTURE_BACKGROUND = '#000000';



export const CAPTURE_PADDING = 20;



export const IMAGE_WAIT_TIMEOUT_MS = 4_000;

/** The CSS positions that place an element by the VIEWPORT rather than by the flow. */
const PINNED_POSITIONS: Record<string, boolean> = { sticky: true, fixed: true };

export type RoastShareFacts = {
  /** Bare X handle as the run resolved it, without the leading `@`. */
  handle: string;
  /** Final slop score in percent. */
  score: number;
  /** Verdict line paired with the score ("Low slop" / "Medium slop" / "High slop"). */
  verdict: string;
  /** Public URL of the audit page the visitor is on. */
  url: string;
};

/**
 * The shared text. ASCII only (repo copy rule: zero dashes), real numbers only,
 * and it never claims a persisted result page - the link is the audit page.
 */
export function buildShareText({ handle, score, verdict, url }: RoastShareFacts): string {
  return `Jev audited @${handle}: ${score}% slop. Verdict: ${verdict}.\n\nRun yours: ${url}`;
}

/** `https://x.com/intent/post?text=<text>` - the share text is embedded in the X intent URL; nothing is written to the clipboard. */
export function buildIntentUrl(text: string): string {
  const intent = new URL('https://x.com/intent/post');
  intent.searchParams.set('text', text);
  return intent.href;
}

/** `roast-<handle>.png`, with anything outside the X handle alphabet dropped. */
export function shareImageFileName(handle: string): string {
  const safe = handle.replace(/[^A-Za-z0-9_]/g, '') || 'result';
  return `roast-${safe}.png`;
}

type CaptureApi = {
  domToBlob: (node: HTMLElement, options: Record<string, unknown>) => Promise<Blob>;
};

let capturePromise: Promise<CaptureApi> | undefined;

/** Loads the vendored capture bundle once; a failed load is not cached. */
function loadCapture(): Promise<CaptureApi> {
  if (capturePromise) return capturePromise;
  capturePromise = new Promise<CaptureApi>((resolve, reject) => {
    const existing = (window as unknown as { modernScreenshot?: CaptureApi }).modernScreenshot;
    if (existing) {
      resolve(existing);
      return;
    }
    const script = document.createElement('script');
    script.src = CAPTURE_SCRIPT_SRC;
    script.onload = () => {
      const api = (window as unknown as { modernScreenshot?: CaptureApi }).modernScreenshot;
      if (api) resolve(api);
      else {
        capturePromise = undefined;
        reject(new Error('capture unavailable'));
      }
    };
    script.onerror = () => {
      capturePromise = undefined;
      reject(new Error('capture unavailable'));
    };
    document.head.append(script);
  });
  return capturePromise;
}

/** The mounted result block, or null when no completed result is on the page. */
export function findResultNode(doc: Document = document): HTMLElement | null {
  return doc.querySelector<HTMLElement>(`[${ROAST_RESULT_ATTR}]`);
}

/** Loads (when it has not arrived yet) and decodes ONE image, both bounded by `deadline`. */
async function isImageDrawable(image: HTMLImageElement, deadline: number): Promise<boolean> {
  if (image.complete) {
    // Finished with no pixels is broken: no load/error event is coming, and no decode can help.
    if (image.naturalWidth === 0) return false;
  } else {
    const loaded = Promise.withResolvers<boolean>();
    const finish = (ok: boolean) => {
      image.removeEventListener('load', onLoad);
      image.removeEventListener('error', onError);
      window.clearTimeout(timer);
      loaded.resolve(ok);
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);
    image.addEventListener('load', onLoad);
    image.addEventListener('error', onError);
    const timer = window.setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
    if (!(await loaded.promise)) return false;
  }
  // Loaded is not drawn: an image that fails to decode is a hole the capture would leave black.
  if (typeof image.decode !== 'function') return true;
  const decoded = Promise.withResolvers<boolean>();
  const timer = window.setTimeout(() => decoded.resolve(false), Math.max(0, deadline - Date.now()));
  const settle = (ok: boolean) => {
    window.clearTimeout(timer);
    decoded.resolve(ok);
  };
  try {
    image.decode().then(() => settle(true), () => settle(false));
  } catch {
    // A decode that throws instead of rejecting is still only an unusable image, never a
    // reason to withhold the export.
    settle(false);
  }
  return decoded.promise;
}

export type ImageReadiness = {
  /** Images inside the block carrying a source, therefore waited for. */
  total: number;
  /**
   * Those that never became drawable before the deadline (broken, blocked, or too slow).
   * They are reported to the visitor, never replaced by an invented placeholder.
   */
  skipped: number;
};



export async function waitForImages(
  node: HTMLElement,
  timeoutMs: number = IMAGE_WAIT_TIMEOUT_MS,
): Promise<ImageReadiness> {
  const images = Array.from(node.querySelectorAll('img')).filter((image) => image.getAttribute('src') !== null);
  if (images.length === 0) return { total: 0, skipped: 0 };
  const deadline = Date.now() + timeoutMs;
  const drawable = await Promise.all(images.map((image) => isImageDrawable(image, deadline)));
  return { total: images.length, skipped: drawable.filter((ok) => !ok).length };
}

export type CaptureOutcome = {
  /** The PNG of the whole result block, framed by {@link CAPTURE_PADDING}. */
  blob: Blob;
  /** Images the block could not deliver; the picture omits them on purpose. */
  skippedImages: number;
};



export async function captureResultPng(node: HTMLElement): Promise<CaptureOutcome> {
  const images = await waitForImages(node);
  if (typeof document !== 'undefined' && document.fonts?.ready) await document.fonts.ready;
  const capture = await loadCapture();
  const rect = node.getBoundingClientRect();
  const blob = await capture.domToBlob(node, {
    scale: 2,
    width: Math.ceil(rect.width) + CAPTURE_PADDING * 2,
    height: Math.ceil(rect.height) + CAPTURE_PADDING * 2,
    backgroundColor: CAPTURE_BACKGROUND,
    // The capture box is measured from the root's BORDER box, so the clone root must not keep
    // the outer margin the page gives it (`.stage` carries `margin-top: 24px`): the padding is
    // the picture's frame and the clone's own box has to sit inside it. The clone is also clipped
    // at that box, because the picture IS the block: anything the block paints past its own box
    // (measured at 1178: the phone column reached the image's bottom edge) would otherwise touch
     
    // first, so the frame stays black rather than transparent.
    style: {
      padding: `${CAPTURE_PADDING}px`,
      boxSizing: 'border-box',
      margin: '0',
      clipPath: `inset(${CAPTURE_PADDING}px)`,
    },
    filter: (candidate: Node) => !(candidate instanceof Element && candidate.hasAttribute(ROAST_SHARE_ATTR)),
    onCloneNode: (clone: Node) => {
      if (!(clone instanceof HTMLElement)) return;
      // The picture carries its image inline: a <source> left in the clone would win over it and draw nothing.
      for (const source of clone.querySelectorAll('picture > source')) source.remove();
      for (const element of clone.querySelectorAll<HTMLElement>('*')) {
        if (PINNED_POSITIONS[element.style.position]) {
          element.style.position = 'relative';
          element.style.top = 'auto';
        }
      }
    },
    features: { removeControlCharacter: true },
  });
  return { blob, skippedImages: images.skipped };
}

/** True when this browser can put an image on the clipboard at all. */
export function supportsImageClipboard(): boolean {
  return typeof ClipboardItem !== 'undefined' && typeof navigator?.clipboard?.write === 'function';
}

export type CopyOutcome = 'image' | 'unsupported';



export async function copyShareResult(image: () => Promise<Blob>): Promise<CopyOutcome> {
  if (!supportsImageClipboard()) return 'unsupported';
  await navigator.clipboard.write([
    new ClipboardItem({ 'image/png': image() }),
  ]);
  return 'image';
}

/** Saves a captured blob through a transient anchor; the object URL is released afterwards. */
export function saveImageBlob(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}



export function postOnX(text: string): void {
  window.open(buildIntentUrl(text), '_blank', 'noopener,noreferrer');
}
