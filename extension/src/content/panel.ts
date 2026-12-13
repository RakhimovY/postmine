import { z } from 'zod';

const openReplySchema = z.object({ status: z.literal(200), nonce: z.uuid() }).strict();
const overlaySchema = z.object({ type: z.literal('PANEL_OVERLAY'), open: z.boolean() }).strict();

type Pushed = { el: HTMLElement; values: Array<[string, string, string]> };
/** X's own inline values of each element the panel touched, as they were before: closing restores each with its priority. */
let pushed: Pushed[] = [];
let follower: MutationObserver | null = null;
 
const SIDE_COLUMN_MIN_ROOM = 290;
/** The collapse control's box: the 30px tool button. */
export const COLLAPSE_SIZE = 30;
/** The control's left edge: half its width outside the panel border (its box is centred on the border line), clamped to the viewport's left edge. */
export function collapseLeft(panelLeft: number): number { return Math.max(0, panelLeft - COLLAPSE_SIZE / 2); }
const follow = (): void => { if (!sameTargets(fitTargets())) pushPage(true); };
const resize = (): void => pushPage(true);
/** The inline values an open panel sets, per X element. X sizes its columns for the full window, so the page yields the panel width and its main row, its ancestors and side column fit that width. The primary column sets none: it is observed, so its mount or replacement re-fits the side column's visibility. */
function fitTargets(): Array<[HTMLElement, Array<[string, string]>]> {
  const targets: Array<[HTMLElement, Array<[string, string]>]> = [];
  const page = document.getElementById('react-root');
  if (page) targets.push([page, [['width', 'auto'], ['margin-right', `${Math.min(400, window.innerWidth)}px`], ['overflow-x', 'clip']]]);
  for (const selector of ['main > div', 'main > div > div', 'main > div > div > div']) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) targets.push([el, [['width', '100%'], ['max-width', '100%'], ['min-width', '0']]]);
  }
  const primary = document.querySelector<HTMLElement>('[data-testid="primaryColumn"]');
  if (primary) targets.push([primary, []]);
  const sidebar = document.querySelector<HTMLElement>('[data-testid="sidebarColumn"]');
  if (sidebar) targets.push([sidebar, [['min-width', '0'], ['flex-shrink', '1']]]);
  return targets;
}
/** True when the fitted elements are the ones already pushed: X's feed batches re-fit only when a target element changed. */
function sameTargets(targets: Array<[HTMLElement, unknown]>): boolean {
  return targets.length === pushed.length && targets.every(([el], i) => el === pushed[i]?.el);
}
 
export function pushPage(open: boolean): void {
  restorePage();
  if (!open) {
    follower?.disconnect(); follower = null;
    window.removeEventListener('resize', resize);
    return;
  }
  for (const [el, props] of fitTargets()) {
    pushed.push({ el, values: props.map(([property]) => [property, el.style.getPropertyValue(property), el.style.getPropertyPriority(property)]) });
    for (const [property, value] of props) el.style.setProperty(property, value, 'important');
  }
  // Measured after the fit, so the row's new width is in effect.
  const sidebar = document.querySelector<HTMLElement>('[data-testid="sidebarColumn"]');
  const primary = document.querySelector<HTMLElement>('[data-testid="primaryColumn"]');
  if (sidebar && primary) {
    const room = window.innerWidth - Math.min(400, window.innerWidth) - primary.getBoundingClientRect().right;
    if (room < SIDE_COLUMN_MIN_ROOM) {
      pushed.find((entry) => entry.el === sidebar)!.values.push(['display', sidebar.style.getPropertyValue('display'), sidebar.style.getPropertyPriority('display')]);
      sidebar.style.setProperty('display', 'none', 'important');
    }
  }
  if (!follower) {
    follower = new MutationObserver(follow);
    // Nested: X mounts or replaces its main row and side column below body while the panel is open; a batch that changes a target re-fits.
    follower.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', resize);
  }
}
function restorePage(): void {
  for (const { el, values } of pushed) {
    for (const [property, value, priority] of values) {
      if (value) el.style.setProperty(property, value, priority);
      else el.style.removeProperty(property);
    }
  }
  pushed = [];
}

/** Both the FAB and toolbar use this one host. No gesture-gated browser API. */
export class InPagePanel {
  private iframe: HTMLIFrameElement | null = null;
  private channel: MessageChannel | null = null;
  private nonce: string | null = null;
  private watchdog: number | undefined;
  private opening = false;
  private generation = 0;
  constructor(private readonly shadow: ShadowRoot, private readonly changed: (opening: boolean, open: boolean) => void) {}

  async toggle(): Promise<void> {
    if (this.iframe || this.opening) { this.close(); return; }
    await this.open();
  }

  async open(): Promise<void> {
    if (this.iframe || this.opening) return;
    const generation = ++this.generation;
    this.opening = true;
    this.report(true, false);
    try {
      const { nonce } = openReplySchema.parse(await chrome.runtime.sendMessage({ type: 'OPEN_PANEL' }));
      if (generation !== this.generation) { this.revoke(nonce); return; }
      this.nonce = nonce;
      const iframe = document.createElement('iframe');
      iframe.className = 'pm-inpage-panel';
      iframe.title = 'PostMine Composer';
      iframe.src = chrome.runtime.getURL('panel.html');
      let loaded = false;
      iframe.addEventListener('load', () => {
        if (this.iframe !== iframe) return;
        if (loaded) { this.close(); return; }
        loaded = true;
        const channel = new MessageChannel();
        this.channel = channel;
        this.watchdog = window.setTimeout(() => { if (this.iframe === iframe) this.close(); }, 5000);
        channel.port1.onmessage = (event: MessageEvent<unknown>) => {
          if (this.iframe !== iframe || !event.data || typeof event.data !== 'object' || !('type' in event.data)) return;
          if (event.data.type === 'PANEL_LOST' || event.data.type === 'PANEL_CLOSE') this.close();
          else if (event.data.type === 'PANEL_READY') {
            this.clearWatchdog();
            this.opening = false;
            this.report(false, true);
          } else {
            // A website dialog is open in the panel: the frame spans the window (transparent; the column stays at the right).
            const overlay = overlaySchema.safeParse(event.data);
            if (overlay.success) iframe.classList.toggle('pm-inpage-panel-overlay', overlay.data.open);
          }
        };
        iframe.contentWindow?.postMessage({ nonce }, `chrome-extension://${chrome.runtime.id}`, [channel.port2]);
      });
      this.iframe = iframe;
      this.shadow.appendChild(iframe);
      this.report(true, true);
    } catch (error) {
      if (generation === this.generation) { this.close(); throw error; }
    }
  }

  close(): void {
    this.generation += 1;
    this.opening = false;
    this.clearWatchdog();
    this.channel?.port1.close();
    this.channel = null;
    this.iframe?.remove();
    this.iframe = null;
    const nonce = this.nonce;
    this.nonce = null;
    this.report(false, false);
    if (nonce) this.revoke(nonce);
  }

  /** X's page follows the panel: it shrinks by the panel width while the panel is open or opening, before the content script reads its bounds. */
  private report(opening: boolean, open: boolean): void {
    pushPage(opening || open);
    this.changed(opening, open);
  }

  private clearWatchdog(): void {
    window.clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }

  private revoke(nonce: string): void {
    void chrome.runtime.sendMessage({ type: 'CLOSE_PANEL', nonce }).catch(() => { /* A fresh open also revokes the old capability. */ });
  }
}
