import { createRoot } from 'react-dom/client';
import { toolForHotkey } from '@/components/dash/composer/tool-hotkeys';
import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { AiCreditUsageProvider } from '../../../src/components/dash/ai-credit-usage';
import { setProductsTransport } from '../../../src/components/context/products/product-model';
import type { RewriteCommand } from '../../../src/components/dash/composer/ai/rewrite-overlay';
import { RewriteDiff } from '../../../src/components/dash/composer/ai/rewrite-ui';
import { usePartRewrite, type PartRewrite, type RewriteFetch } from '../../../src/components/dash/composer/ai/use-part-rewrite';
import { ToastHost } from '../../../src/components/ui/toaster';
import { Button } from '../../../src/components/ui/button';
import { PanelToggleIcon } from '../../../src/components/ui/panel-toggle-icon';
import { notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import { ATTENTION_ACKNOWLEDGED } from '../../../src/components/dash/composer/composer-client';
import { attentionNoticeSchema, authStatusSchema, config, publicReplySchema, setupChangedSchema, type AuthStatus, type GenerateReplyCommandInput, type SetupChanged } from '../protocol';
import { ReplyControl } from './reply-control';
import { ReplyConsent, useReplyConsent, type ReplyBox } from './consent';
import { createReplyContext, liveComposer, readReplyTarget, type ComposeTarget } from './reply-target';
import { InPagePanel, COLLAPSE_SIZE, collapseLeft } from './panel';
import { insertDictated, insertDraft } from './insert-draft';
import { DmTools, type DmMount } from './dm-control';
import { dmComposerInput, onDmPage, openShadowRoots, placeDmHost, writeDraft } from './dm-target';
import 'sonner/dist/styles.css';
import './content.css';

/** A retained compose box: its admitted identity is the engine's identity (a reply's parent post id, or the post box's constant), and a changed identity replaces the mount (`key` is fresh). `kind` selects the reply or post tools and the write path. diffHost is the closed-shadow overlay the diff takes over X's editor with; spacer is the in-flow room a taller diff needs. */
type ReplyMount = { input: HTMLElement; sendButton: HTMLElement; host: HTMLElement; shadow: ShadowRoot; diffHost: HTMLElement; diffLayer: HTMLElement; spacer: HTMLElement; kind: 'reply' | 'post'; identity: string; key: string };
const mounts = new Map<HTMLElement, ReplyMount>();
const dmMounts = new Map<HTMLElement, DmMount>();
let knownOwner: string | null = null;
let ownerGeneration = 0;
 
let replyReady = false;
const replyContext = createReplyContext();
document.addEventListener('click', (event) => {
  const reply = event.target instanceof Element ? event.target.closest('[data-testid="reply"]') : null;
  if (!reply) return;
  replyContext.click(reply.closest<HTMLElement>('article[data-testid="tweet"]'));
}, true);
const contentSheets = __POSTMINE_CONTENT_CSS__.map((css) => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/g, (_match, double, single, bare) =>
    `url("${new URL(double ?? single ?? bare, chrome.runtime.getURL('')).href}")`));
  return sheet;
});

async function openComposer(mode: 'open' | 'toggle') {
  try { await (mode === 'open' ? panel.open() : panel.toggle()); }
  catch { notify({ type: 'error', title: "PostMine couldn't open the Composer. Try again." }); }
}

/** The reply box never fetches: every AI request is a background command (the content build's fetch throws for these routes). */
const commandOnlyFetch: RewriteFetch = () => Promise.reject(new TypeError('reply_box_sends_commands'));

/** Set on an onboarding refusal this module already answered (its notice or its one generic failure): the reply box stays silent for it. */
const REFUSAL_OWNED = 'x-postmine-refusal-owned';



async function asResponse(message: unknown): Promise<Response> {
  const reply = publicReplySchema.parse(await chrome.runtime.sendMessage(message));
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (reply.attention) headers[ATTENTION_ACKNOWLEDGED] = '1';
  if (reply.status === 403 && (reply.body as { error?: unknown } | null | undefined)?.error === 'onboarding_required') {
    headers[REFUSAL_OWNED] = '1';
    if (!reply.attention) notify({ type: 'error', title: en.dashboard.composer.ai.failed });
  }
  return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers });
}

/** The owner's pre-check (AUTH_STATUS and owner change) before any AI flight: a refusal notifies here and starts nothing. */
async function signedInOwner(): Promise<string | null> {
  const status = authStatusSchema.parse(await chrome.runtime.sendMessage({ type: 'AUTH_STATUS' }));
  if (status.state !== 'signed_in' || !status.identity) {
    notify({ type: 'error', title: en.login.sessionExpired, action: { label: 'Log in', onClick: () => { void openComposer('open'); } } });
    return null;
  }
  const ownerId = status.identity.id;
  if (knownOwner && knownOwner !== ownerId) {
    knownOwner = ownerId;
    ownerGeneration += 1;
    redraw();
    notify({ type: 'error', title: 'Your PostMine account changed. Please try again.' });
    return null;
  }
  knownOwner = ownerId;
  return ownerId;
}

 
function consumeFailure(response: Response | null, payload: Record<string, unknown>): boolean {
  if (response === null) return false;
  if (response.status === 401) {
    notify({ type: 'error', title: en.login.sessionExpired, action: { label: 'Log in', onClick: () => { void openComposer('open'); } } });
    return true;
  }
  // An answer for a parent that changed while the request ran: dropped silently (no toast, no insert), the mount is replaced.
  if (response.status === 409 && payload.error === 'reply_target_changed') return true;
   
  if (response.status === 403 && payload.error === 'onboarding_required') return response.headers.get(REFUSAL_OWNED) === '1';
  if (response.status === 403 && (payload.error === 'never_connected' || payload.error === 'reconnect_required' || payload.error === 'no_workspace')) {
    notify({ type: 'error', title: 'Connect your X account in PostMine to generate replies', action: {
      label: en.dashboard.feeds.connect,
      onClick: () => { window.open(`${config.websiteOrigin}/dashboard`, '_blank', 'noopener,noreferrer'); },
    } });
    return true;
  }
  return false;
}

/** The live text of the reply editor: a mutation or an input event updates it, so the engine's stale detection sees every edit. */
function useEditorText(input: HTMLElement): string {
  const [text, setText] = useState(() => input.innerText);
  useLayoutEffect(() => {
    const sync = () => setText(input.innerText);
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(input, { childList: true, subtree: true, characterData: true });
    input.addEventListener('input', sync);
    return () => { observer.disconnect(); input.removeEventListener('input', sync); };
  }, [input]);
  return text;
}



function liveTarget(input: HTMLElement, modalOpen: boolean): ComposeTarget | null {
  const target = readReplyTarget(input, replyContext, { modalOpen });
  return target !== null && liveComposer(target, modalOpen) ? target : null;
}
function admittedTarget(mount: ReplyMount): ComposeTarget | null {
  return liveTarget(mount.input, consentLayer.hasAttribute('data-open'));
}
/** The admitted identity of a compose box right now (a reply's parent post id, or the post box's constant), or null when none is admitted. */
function admittedIdentity(mount: ReplyMount): string | null {
  return admittedTarget(mount)?.identity ?? null;
}

/** A background answer as the shared engine reads it, applied only while the compose box still admits the same identity. */
async function answerFor(mount: ReplyMount, identity: string, message: unknown): Promise<Response> {
  const response = await asResponse(message);
  if (admittedIdentity(mount) === identity) return response;
  return new Response(JSON.stringify({ error: 'reply_target_changed' }), { status: 409, headers: { 'content-type': 'application/json' } });
}

 
async function improveDm(mount: DmMount, command: RewriteCommand): Promise<void> {
  const ownerId = await signedInOwner();
  if (!ownerId) return;
  const draft = mount.input.value;
  const response = await asResponse({ type: 'IMPROVE_POST', ownerId, input: { draft, ...command } });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const text = payload.text;
  if (response.ok && typeof text === 'string') {
    if (mount.input.isConnected && mount.input.value === draft) writeDraft(mount.input, text, text.length);
    return;
  }
  if (!consumeFailure(response, payload)) notify({ type: 'error', title: en.dashboard.composer.ai.failed });
}

/** The Improve tool's glyph slot: the last tool in the row (its svg rotates while busy; the slot does not). */
function lastToolGlyph(mount: ReplyMount): HTMLElement | null {
  const glyphs = mount.shadow.querySelectorAll<HTMLElement>('.pm-native-tool-glyph');
  return glyphs[glyphs.length - 1] ?? null;
}
/** A painted element: an svg, an image or an element with its own text, which X draws as a visible glyph or label (not a padded box). */
function isPainted(element: Element): boolean {
  return element instanceof SVGElement || element.tagName === 'IMG'
    || Array.from(element.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && Boolean(node.textContent?.trim()));
}
/**
 * The painted left edge of the first control to the right of the host in its row: the leftmost painted element at or right of the host's
 * left edge (X's counter ring, add-thread glyph, or the send button's own box). An ancestor of the send button is skipped, because its box
 * carries X's wrapper padding. Null when nothing is painted to the right.
 */
function nextRowEdge(mount: ReplyMount, hostLeft: number): number | null {
  const row = mount.host.parentElement;
  if (!row) return null;
  let edge: number | null = null;
  for (const element of row.querySelectorAll('*')) {
    if (mount.host.contains(element)) continue;
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height || box.left < hostLeft) continue;
    const isSend = element === mount.sendButton;
    if (!isSend && (element.contains(mount.sendButton) || !isPainted(element))) continue;
    if (edge === null || box.left < edge) edge = box.left;
  }
  return edge;
}
/** The host's next sibling that is rendered: X's own hidden nodes paint nothing and are skipped. */
function renderedNextSibling(host: HTMLElement): Element | null {
  let node = host.nextElementSibling;
  while (node && node.getClientRects().length === 0) node = node.nextElementSibling;
  return node;
}


function alignReplyRow(mount: ReplyMount): void {
  const glyph = lastToolGlyph(mount);
  if (!glyph || !mount.host.isConnected || !mount.sendButton.isConnected) return;
  const visible = glyph.getBoundingClientRect(), host = mount.host.getBoundingClientRect(), send = mount.sendButton.getBoundingClientRect();
  if (!visible.width || !send.width) return;
   
  const target = Number.parseFloat(getComputedStyle(mount.host).getPropertyValue('--space-glyph-gap'));
  if (Number.isFinite(target) && !renderedNextSibling(mount.host)?.matches('[data-postmine-reply-host]')) {
    const edge = nextRowEdge(mount, host.left);
    const gap = edge === null ? target : edge - visible.right;
    if (Math.abs(gap - target) >= 0.01) {
      const margin = Number.parseFloat(getComputedStyle(mount.host).marginRight) || 0;
      mount.host.style.marginRight = `${margin + target - gap}px`;
    }
  }
  const dy = send.top + send.height / 2 - (host.top + host.height / 2);
  if (Math.abs(dy) >= 0.05) {
    const top = Number.parseFloat(getComputedStyle(mount.host).top) || 0;
    mount.host.style.top = `${top + dy}px`;
  }
}

/** The visible editor box X draws around the admitted input (its rich-text container), or the input itself when X has none. */
function editorBox(input: HTMLElement): HTMLElement {
  return input.closest<HTMLElement>('[data-testid$="RichTextInputContainer"]') ?? input;
}
 
function createDiffLayer(theme: string) {
  const diffHost = document.createElement('div');
  diffHost.className = 'pm-reply-diff-host'; diffHost.dataset.postmineDiffHost = '';
  diffHost.dataset.appScope = ''; diffHost.dataset.appTheme = theme;
  // Placement is inline: this host is light DOM in the page, and the content stylesheet reaches only shadow roots.
  diffHost.style.position = 'fixed'; diffHost.style.zIndex = '2147483646';
  const diffShadow = diffHost.attachShadow({ mode: 'closed' });
  styles(diffShadow);
  const diffLayer = document.createElement('div');
  diffLayer.className = 'pm-reply-diff-layer'; diffLayer.dataset.appScope = ''; diffLayer.dataset.appTheme = theme;
  // The shared diff paints its "+" gutter left of its box, in the gap beside X's editor: the layer never clips it.
  diffLayer.style.overflow = 'visible';
  diffShadow.appendChild(diffLayer);
  const spacer = document.createElement('div');
  spacer.className = 'pm-reply-diff-spacer'; spacer.dataset.postmineDiffSpacer = '';
  spacer.style.flex = 'none';
  return { diffHost, diffLayer, spacer };
}
/**
 * F-COORD-4: when a candidate appears or changes, the page scrolls the least it needs so the diff's bottom sits above X's toolbar
 * row, which is sticky and does not move. Called only on candidate change, never on scroll or resize; X's nodes are not touched.
 */
function revealDiff(mount: ReplyMount): void {
  const overlayBottom = mount.diffHost.getBoundingClientRect().bottom;
  const toolbarTop = toolbarRow(mount).getBoundingClientRect().top;
   
  // its height below, is kept between the scrollport's top and the lower of its bottom edge and the window's. The editor box is measured
  // because the overlay's own position is only refreshed after this scroll.
  const scroller = mount.kind === 'post' ? scrollableAncestor(mount.input) : null;
  if (scroller) {
    const port = scroller.getBoundingClientRect();
    const top = editorBox(mount.input).getBoundingClientRect().top;
    const bottom = top + mount.diffHost.getBoundingClientRect().height;
    const bottomLimit = Math.min(port.bottom, window.innerHeight);
    const topLimit = Math.max(port.top, 0);
    if (bottom > bottomLimit) scroller.scrollTop += bottom - bottomLimit;
    else if (top < topLimit) scroller.scrollTop -= topLimit - top;
    return;
  }
  if (overlayBottom <= toolbarTop) return;
  window.scrollBy(0, overlayBottom - toolbarTop);
}
/** The nearest ancestor that scrolls its own content, or null when only the page scrolls. */
function scrollableAncestor(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node && node !== document.documentElement; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}


function hostPlaced(mount: ReplyMount, anchor: HTMLElement): boolean {
  if (mount.kind === 'reply') return mount.host.nextSibling === anchor;
  return mount.host.parentNode === anchor.parentNode && (mount.host.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}
/** Removes the overlay and the spacer: X's editor and toolbar are back in their own layout. */
function detachDiff(mount: ReplyMount): void {
  mount.diffHost.remove();
  mount.spacer.remove();
}
/** Places the overlay over X's editor box: its top, left and width. The diff wraps to this width, so its height is measured after it. */
function placeDiffLayer(mount: ReplyMount): void {
  const box = editorBox(mount.input);
  if (!box.isConnected) return;
  const editor = box.getBoundingClientRect();
  mount.diffHost.style.top = `${editor.top}px`;
  mount.diffHost.style.left = `${editor.left}px`;
  mount.diffHost.style.width = `${editor.width}px`;
}
/** The overlay is as tall as the live editor box or the diff, whichever is taller. */
function fitDiffHost(mount: ReplyMount, diffHeight: number): void {
  const box = editorBox(mount.input);
  if (!box.isConnected) return;
  mount.diffHost.style.height = `${Math.max(box.getBoundingClientRect().height, diffHeight)}px`;
}


function sizeSpacer(mount: ReplyMount, diffHeight: number): void {
  const box = editorBox(mount.input);
  if (!box.isConnected) return;
  if (mount.spacer.previousSibling !== box) box.after(mount.spacer);
  mount.spacer.style.height = `${diffHeight}px`;
}


function writeGuard(mount: ReplyMount): () => boolean {
  const owner = established;
  const generation = ownerGeneration;
  return () => {
    const target = admittedTarget(mount);
    return owner !== null && replyReady && established === owner && ownerGeneration === generation
      && mounts.get(mount.input) === mount && target !== null && target.identity === mount.identity && target.sendButton === mount.sendButton;
  };
}
 
function consumeWriteError(error: unknown): boolean {
  return error instanceof Error && error.message === 'reply_write_cancelled';
}


function holdGate(busyRef: RefObject<boolean>, setBusy: (value: boolean) => void, write: Promise<void>): Promise<void> {
  if (busyRef.current) return write;
  busyRef.current = true;
  setBusy(true);
  return write.finally(() => { busyRef.current = false; setBusy(false); });
}

function NativeReply({ mount, busy, busyRef, setBusy }: { mount: ReplyMount; busy: boolean; busyRef: RefObject<boolean>; setBusy: (value: boolean) => void }) {
  const consent = useReplyConsent();
  const text = useEditorText(mount.input);
  const diffRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => { alignReplyRow(mount); });
   
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Only the user's own keys drive the mic: a page's synthetic key never starts or stops a capture.
      if (!event.isTrusted) return;
      const tool = toolForHotkey(event);
      const button = tool ? mount.shadow.querySelector<HTMLButtonElement>(`[data-composer-tool="${tool}"]`) : null;
      if (!button) return;
      event.preventDefault(); event.stopPropagation();
      if (!button.disabled) button.click();
    };
    mount.input.addEventListener('keydown', onKey, true);
    return () => mount.input.removeEventListener('keydown', onKey, true);
  }, [mount]);
  useLayoutEffect(() => {
    const glyph = lastToolGlyph(mount);
    if (!glyph) return;
    const size = new ResizeObserver(() => alignReplyRow(mount));
    size.observe(mount.host); size.observe(mount.sendButton); size.observe(glyph);
    if (mount.host.parentElement) size.observe(mount.host.parentElement);
    return () => size.disconnect();
  }, [mount, busy]);
   
  // X draws them inside the send button's wrapper, so the observer watches the row's subtree, not only its direct children.
  useLayoutEffect(() => {
    const row = mount.host.parentElement;
    if (!row) return;
    const children = new MutationObserver(() => alignReplyRow(mount));
    children.observe(row, { childList: true, subtree: true });
    return () => children.disconnect();
  }, [mount]);
  // The host writes a candidate through the editor. An identical text is not written again; a write for a post the box no
  // longer admits is refused (the engine shows its one failure). Every write holds the operation gate until it settles.
  const host = useMemo(() => ({
    updatePart: (_partId: string, patch: { text?: string }) => {
      if (patch.text === undefined || mount.input.innerText === patch.text) return;
      if (admittedIdentity(mount) !== mount.identity) return Promise.reject(new Error('reply_target_changed'));
      return holdGate(busyRef, setBusy, insertDraft(mount.input, patch.text, writeGuard(mount)));
    },
  }), [mount, busyRef, setBusy]);
  const rewrite = usePartRewrite(host, { id: mount.identity, text }, commandOnlyFetch, undefined, consumeFailure, consumeWriteError);
  const overlay = rewrite.overlay;
  const candidate = overlay?.candidate ?? null;
  // The diff takes over X's editor while the engine holds a candidate; its overlay and spacer exist only for that span.
   
  // re-places the overlay, and an editor-box resize only refits the overlay height from the cached diff height.
  useLayoutEffect(() => {
    if (candidate === null) return;
    let diffHeight = 0;
    const measure = () => {
      if (!diffRef.current) return;
      placeDiffLayer(mount);
      diffHeight = diffRef.current.getBoundingClientRect().height;
      sizeSpacer(mount, diffHeight);
      fitDiffHost(mount, diffHeight);
      syncContentBounds();
    };
    const place = () => { placeDiffLayer(mount); syncContentBounds(); };
    // The overlay follows the live editor box on every box change; the spacer depends only on the diff height, so it is never written here.
    const followBox = () => { placeDiffLayer(mount); fitDiffHost(mount, diffHeight); syncContentBounds(); };
    document.documentElement.appendChild(mount.diffHost);
    measure();
    revealDiff(mount);
    place();
    const diffSize = new ResizeObserver(measure);
    const boxSize = new ResizeObserver(followBox);
    boxSize.observe(editorBox(mount.input));
    if (diffRef.current) diffSize.observe(diffRef.current);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', place, true);
    return () => {
      diffSize.disconnect();
      boxSize.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', place, true);
      detachDiff(mount);
    };
  }, [mount, candidate]);
  // One AI flight per tab across every reply box: a second request waits for the first to settle (the shared busy gate).
  async function flight(run: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try { await run(); }
    catch { notify({ type: 'error', title: en.dashboard.composer.ai.failed }); }
    finally { busyRef.current = false; setBusy(false); }
  }
  function generate(tone: GenerateReplyCommandInput['tone'], thoughts: string, pitch: boolean) {
    return flight(async () => {
       
      if (mount.kind !== 'reply') return;
      const postId = admittedIdentity(mount);
      if (postId === null) { notify({ type: 'error', title: 'The reply input changed. Please try again.' }); return; }
      if (postId !== mount.identity) return;
      const ownerId = await signedInOwner();
      if (!ownerId) return;
      await rewrite.propose(() => answerFor(mount, postId, { type: 'GENERATE_REPLY', ownerId, input: { postId, tone, ...(thoughts ? { thoughts } : {}), ...(pitch ? { pitch: true } : {}) } }));
    });
  }
  // The one adapter for every rewrite entry: the initial Improve and the diff popover's instructions and chips (`followUp` below).
  function improve(command: RewriteCommand) {
    return flight(async () => {
      const identity = admittedIdentity(mount);
      if (identity === null) { notify({ type: 'error', title: 'The reply input changed. Please try again.' }); return; }
      if (identity !== mount.identity) return;
      const ownerId = await signedInOwner();
      if (!ownerId) return;
       
      await rewrite.run(command, (body) => answerFor(mount, identity, mount.kind === 'post'
        ? { type: 'IMPROVE_POST', ownerId, input: { draft: body.text, ...command } }
        : { type: 'IMPROVE_REPLY', ownerId, input: { postId: identity, draft: body.text, ...command } }));
    });
  }
   
  const followUp: PartRewrite = {
    ...rewrite,
    run: (command: RewriteCommand) => improve(command),
    accept: () => { if (!busyRef.current) rewrite.accept(); },
    reject: () => { if (!busyRef.current) rewrite.reject(); },
  };
   
  const dictated = (dictatedText: string) => {
    void holdGate(busyRef, setBusy, insertDictated(mount.input, dictatedText, writeGuard(mount))).catch((error: unknown) => {
      if (!consumeWriteError(error)) notify({ type: 'error', title: en.dashboard.composer.ai.failed });
    });
  };
  return <>
    {overlay && candidate !== null ? createPortal(<RewriteDiff overlay={overlay} nodeRef={diffRef} />, mount.diffLayer) : null}
    <ReplyControl rewrite={followUp} generate={generate} allowGenerate={mount.kind === 'reply'} improve={improve} dictate={{ onText: dictated, scope: knownOwner ?? '' }} draftText={text} busy={busy} popoverHost={replyLayer} diffRef={diffRef} consent={(run) => consent(mount, run)}
      openContext={() => { window.open(`${config.websiteOrigin}/dashboard?view=website#products`, '_blank', 'noopener,noreferrer'); }} />
  </>;
}
const fabHost = document.createElement('div');
fabHost.dataset.appScope = ''; fabHost.dataset.appTheme = 'dark';
fabHost.dataset.postmineHost = '';
const fabShadow = fabHost.attachShadow({ mode: 'closed' });
document.documentElement.appendChild(fabHost);
const rootElement = document.createElement('div');
rootElement.className = 'pm-content-root';
fabShadow.appendChild(rootElement);
const replyHost = document.createElement('div');
replyHost.dataset.appScope = ''; replyHost.dataset.appTheme = 'dark';
replyHost.dataset.postminePopoverHost = '';
const replyShadow = replyHost.attachShadow({ mode: 'closed' });
document.documentElement.appendChild(replyHost);
const replyLayer = document.createElement('div');
replyLayer.className = 'pm-reply-layer';
replyLayer.dataset.appScope = ''; replyLayer.dataset.appTheme = 'dark';
replyShadow.appendChild(replyLayer);
const consentLayer = document.createElement('div');
consentLayer.className = 'pm-consent-layer';
consentLayer.dataset.appScope = ''; consentLayer.dataset.appTheme = 'dark';
replyShadow.appendChild(consentLayer);
const root = createRoot(rootElement);
let panelOpening = false;
let panelOpen = false;
function clipContentHost(host: HTMLElement, rect: DOMRect, panelLeft: number, viewportHeight: number) {
  const clip = `inset(${-rect.top}px ${rect.right - panelLeft}px ${rect.bottom - viewportHeight}px ${-rect.left}px)`;
  if (host.style.clipPath !== clip) host.style.clipPath = clip;
}
/** X's reply toolbar row: the Reply button's parent, whose top edge the diff must not cover. */
function toolbarRow(mount: ReplyMount): HTMLElement {
  return mount.sendButton.parentElement ?? mount.sendButton;
}
/**
 * F-COORD-4 (round 2): each diff's visible area ends at X's toolbar row, or at the viewport bottom when that is higher, so the
 * overlay never paints over the row. The clip is on the owned host only, and the left side stays open so the "+" gutter shows.
 * Re-evaluated on every sync: candidate change, scroll, resize, and the panel's open and close.
 */
function clipDiffHosts(): void {
  const open = panelOpening || panelOpen;
  const panelLeft = window.innerWidth - Math.min(400, window.innerWidth);
  for (const mount of mounts.values()) {
    const host = mount.diffHost;
    if (!host.isConnected) continue;
    const rect = host.getBoundingClientRect();
    const edge = Math.min(window.innerHeight, toolbarRow(mount).getBoundingClientRect().top);
    const right = open ? Math.max(0, rect.right - panelLeft) : -window.innerWidth;
    const bottom = Math.max(0, rect.bottom - edge);
    const clip = `inset(0px ${right}px ${bottom}px ${-rect.left}px)`;
    if (host.style.clipPath !== clip) host.style.clipPath = clip;
  }
}
function syncContentBounds() {
  const hosts = [...mounts.values()].map(({ host }) => host);
  if (!panelOpening && !panelOpen) {
    rootElement.style.setProperty('--pm-panel-width', '0px');
    replyLayer.style.setProperty('--pm-panel-width', '0px');
    consentLayer.style.setProperty('--pm-panel-width', '0px');
    rootElement.style.clipPath = '';
    for (const host of hosts) host.style.clipPath = '';
    clipDiffHosts();
    return;
  }
  const panelWidth = Math.min(400, window.innerWidth);
  const panelLeft = window.innerWidth - panelWidth;
  const viewportHeight = window.innerHeight;
  // Read every owned host before any style write; leave X's DOM and reply input untouched.
  const rects = [rootElement.getBoundingClientRect(), ...hosts.map((host) => host.getBoundingClientRect())];
  rootElement.style.setProperty('--pm-panel-width', `${panelWidth}px`);
  replyLayer.style.setProperty('--pm-panel-width', `${panelWidth}px`);
  consentLayer.style.setProperty('--pm-panel-width', `${panelWidth}px`);
  // The collapse control's left edge sits half its width left of the panel border, clamped to the viewport's left edge; the root's clip covers its whole box.
  const collapseX = collapseLeft(panelLeft);
  rootElement.style.setProperty('--pm-collapse-left', `${collapseX}px`);
  clipContentHost(rootElement, rects[0]!, collapseX + COLLAPSE_SIZE, viewportHeight);
  hosts.forEach((host, index) => clipContentHost(host, rects[index + 1]!, panelLeft, viewportHeight));
  clipDiffHosts();
}
const panel = new InPagePanel(fabShadow, (opening, open) => {
  panelOpening = opening; panelOpen = open; syncContentBounds(); redraw();
});
function syncActiveContentBounds() { if (panelOpening || panelOpen) syncContentBounds(); }
window.addEventListener('resize', syncActiveContentBounds);
window.addEventListener('scroll', syncActiveContentBounds, true);
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object' || !('type' in message)) return;
  if (message.type === 'TOGGLE_PANEL') void openComposer('toggle');
  if (message.type === 'SETUP_CHANGED') {
    const push = setupChangedSchema.safeParse(message);
    if (push.success) applyPush(push.data);
  }
   
  if (attentionNoticeSchema.safeParse(message).success) {
    notify({ type: 'error', title: en.login.attentionTitle, action: { label: en.login.attentionAction, onClick: () => { window.open(`${config.websiteOrigin}/dashboard`, '_blank', 'noopener,noreferrer'); } } });
  }
});
window.addEventListener('pagehide', (event) => { if (event.isTrusted) panel.close(); });

 
function liveReplyBox(box: ReplyBox): boolean {
  return replyReady && box.input.isConnected && (mounts.get(box.input)?.key === box.key || dmMounts.get(box.input)?.key === box.key);
}

/** Products are read through the background's API client (signed-in owner only; the reply box mounts only when signed in). */
setProductsTransport(async () => asResponse({ type: 'PRODUCTS' }));
function ContentSurface() {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const active = panelOpening || panelOpen;
  return <NextIntlClientProvider locale="en" messages={en} timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone}>
    <AiCreditUsageProvider initialSnapshot={null} onHostNavigate={() => {
      const opened = window.open(`${config.websiteOrigin}/dashboard?view=plans`, '_blank', 'noopener,noreferrer');
      // noopener intentionally returns no window handle; navigation is a real user click.
      void opened;
    }}>
      {!active ? <Button variant="logo" type="button" className="pm-native-fab" aria-label="Open PostMine composer" aria-expanded={false}
        onClick={(event) => { if (event.nativeEvent.isTrusted) void openComposer('toggle'); }}>
        <img src={chrome.runtime.getURL('mark-512.png')} alt="" width={55} height={55} />
      </Button> : null}
      {active ? <Button variant="tool" iconOnly type="button" className="pm-panel-collapse" aria-label="Collapse PostMine composer" onClick={() => panel.close()}>
        <PanelToggleIcon side="right" size={20} />
      </Button> : null}
      <ReplyConsent container={consentLayer} ownerOf={signedInOwner} refused={(reply) => consumeFailure(new Response(null, { status: reply.status }), (reply.body ?? {}) as Record<string, unknown>)} live={liveReplyBox}>
        {Array.from(mounts.values()).map((mount) => createPortal(<NativeReply key={`${mount.key}:${ownerGeneration}`} mount={mount} busy={busy} busyRef={busyRef} setBusy={setBusy} />, mount.shadow))}
        {Array.from(dmMounts.values()).map((mount) => createPortal(<DmTools key={mount.key} mount={mount} popoverHost={replyLayer} ownerScope={knownOwner ?? ''} improve={(command) => improveDm(mount, command)} />, mount.shadow))}
      </ReplyConsent>
      {createPortal(<ToastHost />, consentLayer)}
    </AiCreditUsageProvider>
  </NextIntlClientProvider>;
}
function redraw() { root.render(<ContentSurface />); }
function styles(shadow: ShadowRoot) { shadow.adoptedStyleSheets = contentSheets; }
let discoveryScheduled = false;
function discover() {
  discoveryScheduled = false;
  replyContext.sync();
  const background = getComputedStyle(document.body).backgroundColor.match(/\d+/g)?.slice(0, 3).map(Number);
  const theme = background && background.reduce((sum, channel) => sum + channel, 0) > 384 ? 'light' : 'dark';
  fabHost.dataset.appTheme = theme;
  replyHost.dataset.appTheme = theme;
  replyLayer.dataset.appTheme = theme;
  consentLayer.dataset.appTheme = theme;
  const consentOpen = consentLayer.hasAttribute('data-open');
   
  for (const [input, mount] of mounts) {
    // Validity is checked for every mount, including while the consent modal is open (its aria-hidden page is not a hidden toolbar).
    const target = replyReady && input.isConnected ? liveTarget(input, consentOpen) : null;
    // A changed admitted parent (or Reply button) replaces the mount: the engine's identity is the post it was drafted for.
    if (!target || target.kind !== mount.kind || target.sendButton !== mount.sendButton || target.identity !== mount.identity) { mount.host.remove(); detachDiff(mount); mounts.delete(input); }
    else {
      mount.host.dataset.appTheme = theme;
      mount.diffHost.dataset.appTheme = theme;
      mount.diffLayer.dataset.appTheme = theme;
      if (!hostPlaced(mount, target.mountBefore)) target.mountBefore.before(mount.host);
    }
  }
  for (const input of replyReady ? document.querySelectorAll<HTMLElement>('[contenteditable="true"][data-testid^="tweetTextarea_"]') : []) {
    const target = liveTarget(input, consentOpen);
    if (!target || mounts.has(input)) continue;
    const host = document.createElement('span');
    host.className = 'pm-reply-host'; host.dataset.postmineReplyHost = '';
    host.dataset.appScope = ''; host.dataset.appTheme = theme;
    const shadow = host.attachShadow({ mode: 'closed' });
    styles(shadow);
    target.mountBefore.before(host);
    const { diffHost, diffLayer, spacer } = createDiffLayer(theme);
    mounts.set(input, { input, sendButton: target.sendButton, host, shadow, diffHost, diffLayer, spacer, kind: target.kind, identity: target.identity, key: crypto.randomUUID() });
  }
   
  // Every open shadow root there is observed, so a composer rendered later inside an attached root still gets a scan.
  const dmScan = replyReady && onDmPage(location.pathname);
  const shadows = dmScan ? openShadowRoots(document) : [];
  for (const root of shadows) watchShadowRoot(root);
  const dmInput = dmScan ? dmComposerInput([document, ...shadows]) : null;
  for (const [input, mount] of dmMounts) {
    if (input !== dmInput) { mount.host.remove(); dmMounts.delete(input); }
  }
  if (dmInput) {
    const current = dmMounts.get(dmInput);
    // Every pass re-checks a connected host's place in the row, so X's group rendered later is picked up.
    if (current?.host.isConnected) placeDmHost(dmInput, current.host);
    else {
      // X can remove the host while keeping the textarea: it is mounted again under a fresh key, once X's group is there to place it before.
      dmMounts.delete(dmInput);
      const host = document.createElement('div');
      host.className = 'pm-dm-host';
      host.dataset.postmineDmHost = ''; host.dataset.appScope = ''; host.dataset.appTheme = theme;
      host.style.marginRight = 'var(--space-field, 8px)';
      const shadow = host.attachShadow({ mode: 'closed' });
      styles(shadow);
      if (placeDmHost(dmInput, host)) dmMounts.set(dmInput, { input: dmInput, host, shadow, key: crypto.randomUUID() });
    }
  }
  syncContentBounds();
  redraw();
}
styles(fabShadow);
styles(replyShadow);
/** The overlay's own nodes: their style writes (spacer height, clip, host margin) are not page changes and never queue a discovery pass. */
const OWN_NODE = '[data-postmine-host],[data-postmine-reply-host],[data-postmine-popover-host],[data-postmine-diff-host],[data-postmine-diff-spacer],[data-postmine-dm-host]';
/**
 * A record is a page change unless it writes an overlay-owned node, or only inserts or removes the diff spacer (the overlay's own room
 * in X's box). Moving our reply host is a page change: X reparented it, and discovery puts it back.
 */
function pageChange(record: MutationRecord): boolean {
  const target = record.target instanceof Element ? record.target : record.target.parentElement;
  if (target?.closest(OWN_NODE)) return false;
  const changed = [...record.addedNodes, ...record.removedNodes];
  return changed.length === 0 || !changed.every((node) => node instanceof Element && node.matches('[data-postmine-diff-spacer]'));
}
new MutationObserver((records) => {
  if (!records.some(pageChange)) return;
  if (!discoveryScheduled) { discoveryScheduled = true; requestAnimationFrame(discover); }
}).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'] });
 
const observedShadowRoots = new WeakSet<ShadowRoot>();
const shadowObserver = new MutationObserver(() => {
  if (!discoveryScheduled) { discoveryScheduled = true; requestAnimationFrame(discover); }
});
function watchShadowRoot(root: ShadowRoot) {
  if (observedShadowRoots.has(root)) return;
  observedShadowRoots.add(root);
  shadowObserver.observe(root, { childList: true, subtree: true });
}
 
let established: string | null = null;
let authInFlight = false;
let authStale = false;
function applyAuthReply(status: AuthStatus) {
  const ownerId = status.state === 'signed_in' ? status.identity?.id ?? null : null;
  established = status.setup === 'complete' ? ownerId : null;
  replyReady = established !== null;
  discover();
}
function applyPush(push: SetupChanged) {
  // A push that arrives while an AUTH_STATUS is in flight makes that reply stale.
  if (authInFlight) authStale = true;
  const keeps = push.state === 'signed_in' && push.setup === 'complete' && established !== null && push.ownerId === established;
  if (!keeps) { established = null; replyReady = false; }
  discover();
  requestAuth();
}
/** At most one AUTH_STATUS in flight; a trigger during flight marks its reply stale, and a stale reply is dropped for exactly one new request. */
function requestAuth() {
  if (authInFlight) { authStale = true; return; }
  authInFlight = true;
  void chrome.runtime.sendMessage({ type: 'AUTH_STATUS', refresh: true }).then((message: unknown) => finishAuth(message), () => finishAuth(undefined));
}
function finishAuth(message: unknown) {
  authInFlight = false;
  const stale = authStale;
  authStale = false;
  if (stale) { requestAuth(); return; }
  const state = authStatusSchema.safeParse(message);
  if (!state.success) return;
  if (knownOwner === null) knownOwner = state.data.identity?.id ?? null;
  applyAuthReply(state.data);
}
requestAuth();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') requestAuth(); });
discover();
