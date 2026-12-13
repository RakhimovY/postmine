


const COPIED = [
  'boxSizing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth',
  'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight',
  'textTransform', 'wordSpacing', 'textIndent', 'tabSize',
] as const;

/**
 * The marker at `offset`, relative to the textarea's padding box (scroll not applied), or null
 * outside the browser. The mirror is as wide as the textarea's content box, so text wraps where the
 * textarea wraps; its computed `width` can differ from that (box-sizing, auto) and would misplace it.
 */
function markerAt(textarea: HTMLTextAreaElement, offset: number): { top: number; left: number; height: number } | null {
  if (typeof document === 'undefined') return null;
  const style = window.getComputedStyle(textarea);
  const contentWidth = textarea.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const mirror = document.createElement('div');
  for (const key of COPIED) mirror.style[key] = style[key];
  mirror.style.width = `${Math.max(0, contentWidth)}px`;
  mirror.style.boxSizing = 'content-box';
  mirror.style.position = 'absolute';
  mirror.style.visibility = 'hidden';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  mirror.style.top = '0';
  mirror.style.left = '-9999px';
  mirror.textContent = textarea.value.slice(0, offset);
  const marker = document.createElement('span');
  marker.textContent = '\u200b';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const result = { top: marker.offsetTop, left: marker.offsetLeft, height: marker.offsetHeight };
  mirror.remove();
  return result;
}

/** The viewport rectangle of the line box at `offset` (zero width), or null outside the browser. */
export function textareaOffsetRect(textarea: HTMLTextAreaElement, offset: number): DOMRect | null {
  const marker = markerAt(textarea, offset);
  if (!marker) return null;
  const box = textarea.getBoundingClientRect();
  return new DOMRect(box.left + textarea.clientLeft + marker.left - textarea.scrollLeft, box.top + textarea.clientTop + marker.top - textarea.scrollTop, 0, marker.height);
}

/**
 * The line box at `offset` in the coordinates of the textarea's offset parent, which is the
 * containing block of an absolutely positioned sibling (a selection tip). Null outside the browser.
 */
export function textareaCaretInParent(textarea: HTMLTextAreaElement, offset: number): { top: number; left: number; height: number } | null {
  const marker = markerAt(textarea, offset);
  if (!marker) return null;
  return {
    top: textarea.offsetTop + textarea.clientTop + marker.top - textarea.scrollTop,
    left: textarea.offsetLeft + textarea.clientLeft + marker.left - textarea.scrollLeft,
    height: marker.height,
  };
}
