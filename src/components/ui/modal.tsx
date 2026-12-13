'use client';

/**
 * The ONE modal shell of the app (CHANGE 80d). Every modal, dialog and bottom sheet renders through this file.
 *
 * Desktop (>=640px): a centred Base UI Dialog that fades and scales in from the centre.
 * Phone (<640px): a Base UI Drawer bottom sheet with a drag handle. It opens at its content height (capped at the full
 *   snap, 96% of the viewport), grows when its content grows or when it is dragged up, and a downward drag past the
 *   threshold closes it. Longer content scrolls inside the sheet. It animates in and out on both platforms.
 *
 * One header on both: the title on the left, the close button on the right, on one centre line. The close
 * glyph is muted and turns to the text colour on hover and focus. Footer is optional and sits at the bottom.
 * The breakpoint is one value (MOBILE_QUERY, exported for every phone-only JS check); the CSS gates use the same 639px boundary.
 * DesktopOnlyProvider is the opt-in for a desktop-only host (the extension panel): under it every dialog and useIsPhone() render desktop at any width.
 */

import { createContext, useContext, useId, useLayoutEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { Drawer } from '@base-ui/react/drawer';
import { Dialog } from '@base-ui/react/dialog';
import { IconClose } from '@/components/app/icons';
import { Button } from './button';

type ModalPortalContainer = React.ComponentProps<typeof Dialog.Portal>['container'];
const ModalScope = createContext(false);
/** Portaled controls inherit their trigger's React modal scope, not the page's elevation. */
export const useModalScope = () => useContext(ModalScope);

/** Phone sheet: the full snap (a drag up), as a fraction of the viewport height. The default opens at the content height. */
export const SHEET_FULL_SNAP = 0.96;
/** The default snap before the content has been measured (the first frame of an opening). */
const SHEET_DEFAULT_SNAP = 0.62;
 
const SIZE_WIDTH = { sm: 420, compact: 480, md: 560, lg: 720 } as const;

import { MOBILE_QUERY } from './mobile-query';
export { MOBILE_QUERY };
const subscribeMobile = (notify: () => void) => {
  if (typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const readMobile = () => typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_QUERY).matches;
const readServerMobile = () => false;
const DesktopOnlyContext = createContext(false);
/** Opt-in for a desktop-only host (the extension panel): every Modal and useIsPhone() below it render desktop at any width. Default off. */
export function DesktopOnlyProvider({ children }: { children: ReactNode }) {
  return <DesktopOnlyContext.Provider value={true}>{children}</DesktopOnlyContext.Provider>;
}
const DesktopModalContext = createContext(false);
/** The desktop dialog variant for every Modal below it (the extension's tab pages). Unlike DesktopOnlyProvider it leaves useIsPhone() and the page's phone layout unchanged. */
export function DesktopModalProvider({ children }: { children: ReactNode }) {
  return <DesktopModalContext.Provider value={true}>{children}</DesktopModalContext.Provider>;
}
export const useDesktopOnly = () => useContext(DesktopOnlyContext);
const PhoneLayoutContext = createContext(false);
/** Forces the phone layout for useIsPhone() below it: the extension panel's tab pages keep their phone layout while the frame spans the window. Default off. */
export function PhoneLayoutProvider({ children }: { children: ReactNode }) {
  return <PhoneLayoutContext.Provider value={true}>{children}</PhoneLayoutContext.Provider>;
}
/** Phone (<640px) check for a JS surface that switches between a popover and the bottom sheet (the duration picker). Always false under DesktopOnlyProvider. */
export const useIsPhone = () => {
  const desktopOnly = useDesktopOnly();
  const forcedPhone = useContext(PhoneLayoutContext);
  const phone = useSyncExternalStore(subscribeMobile, readMobile, readServerMobile);
  return (phone || forcedPhone) && !desktopOnly;
};

type ModalProps = {
  open: boolean;
  /** ReactNode to support title + badge combos */
  title: React.ReactNode;
  titleId?: string;
  children: React.ReactNode;
  /** Footer row (Cancel/Save). Omit when not editing. */
  footer?: React.ReactNode;
  /** Extra CSS class on the content shell (layout of the body only; never the header, surface or close) */
  className?: string;
  /** The shared desktop width scale. Default sm. */
  size?: keyof typeof SIZE_WIDTH;
  /** Localized aria-label for the close button */
  closeLabel?: string;
  /** A full-bleed body: no body padding, and the body scrolls inside the shell. The content owns its own padding. */
  flushBody?: boolean;
  /** The portal target of the dialog and the phone sheet: a closed shadow root's layer in the extension. Default: the document body. */
  container?: ModalPortalContainer;
} & ({ required: true; onClose?: never } | { required?: false; onClose: () => void });

export function Modal({
  open,
  title,
  titleId,
  required,
  onClose,
  children,
  footer,
  className,
  size = 'sm',
  closeLabel = 'Close',
  flushBody = false,
  container,
}: ModalProps) {
  const generatedId = useId();
  const resolvedTitleId = titleId ?? generatedId;
  const desktopOnly = useDesktopOnly();
  const desktopModal = useContext(DesktopModalContext) || desktopOnly;
  const mobile = useIsPhone() && !desktopModal;
  function onOpenChange(next: boolean, details: { cancel: () => void }) {
    if (next) return;
    if (required) details.cancel();
    else onClose();
  }
  // The popup and body elements, held as state: the drawer's portal mounts after the first render, and the measurement runs on that mount.
  const [popupEl, setPopupEl] = useState<HTMLDivElement | null>(null);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  // The phone sheet opens at its content height, capped at the full snap; a drag up reaches the full snap, and the
  // default follows the content as it changes (an expanded section grows the sheet). `full` is the one drag state.
  const [contentPx, setContentPx] = useState<number | null>(null);
  const [full, setFull] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setFull(false);
  }
  const fullPx = Math.round((typeof window === 'undefined' ? 0 : window.innerHeight) * SHEET_FULL_SNAP);
  const defaultPx = contentPx === null ? null : Math.min(contentPx, fullPx);
  const defaultSnap: number | string = defaultPx === null ? SHEET_DEFAULT_SNAP : `${defaultPx}px`;
  const sheetStyle = defaultPx === null ? undefined : { '--sheet-default-height': `${defaultPx}px` } as CSSProperties;
  // The natural height: each child of the popup at its own size, the body at its scroll height (the body is not stretched,
  // so a long body still reports its full height and scrolls inside the sheet at the full snap).
  useLayoutEffect(() => {
    const popup = popupEl;
    const body = bodyEl;
    if (!open || !mobile || !popup || !body) return;
    const measure = () => {
      let height = 0;
      for (const el of Array.from(popup.children) as HTMLElement[]) {
        height += el === body ? body.scrollHeight : el.offsetHeight;
      }
      // The handle's fixed margin is part of the sheet; the footer's auto top margin is free space, not content, so it is not counted.
      const handle = popup.querySelector<HTMLElement>('.pm-drawer-handle');
      if (handle) { const margin = getComputedStyle(handle); height += parseFloat(margin.marginTop) + parseFloat(margin.marginBottom); }
      const edge = getComputedStyle(popup);
      height += parseFloat(edge.paddingTop) + parseFloat(edge.paddingBottom) + parseFloat(edge.borderTopWidth) + parseFloat(edge.borderBottomWidth);
      setContentPx(Math.ceil(height));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    for (const el of Array.from(body.children)) observer.observe(el);
    return () => observer.disconnect();
  });

  return (
    <ModalScope.Provider value={open}>
      {/* PHONE: the Base UI Drawer bottom sheet (hidden on desktop by the CSS gate below) */}
      <div className="sm:hidden">
        <Drawer.Root
          open={open && mobile}
          onOpenChange={onOpenChange}
          disablePointerDismissal={required}
          modal
          swipeDirection="down"
          snapPoints={[defaultSnap, SHEET_FULL_SNAP]}
          snapPoint={full ? SHEET_FULL_SNAP : defaultSnap}
          onSnapPointChange={(value) => setFull(value === SHEET_FULL_SNAP)}
        >
          <Drawer.Portal container={container}>
            <Drawer.Backdrop className="pm-drawer-overlay" />
            <Drawer.Viewport className="pm-drawer-viewport">
              <Drawer.Popup
                ref={setPopupEl}
                data-base-ui-swipe-ignore={required || undefined}
                className={`pm-drawer-content${className ? ` ${className}` : ''}`}
                data-snap={full ? 'full' : 'default'}
                style={sheetStyle}
                aria-labelledby={resolvedTitleId}
                aria-describedby={undefined}
              >
                {!required && <div className="pm-drawer-handle" aria-hidden="true" />}
                <div className="modal-head">
                  <Drawer.Title className="modal-title" id={resolvedTitleId}>{title}</Drawer.Title>
                  {!required && <div className="modal-actions">
                    <Drawer.Close render={<Button type="button" variant="secondary" size="S" iconOnly className="modal-close" />} aria-label={closeLabel}><IconClose size={16} /></Drawer.Close>
                  </div>}
                </div>
                <div className="modal-body" ref={setBodyEl} data-flush={flushBody || undefined}>{children}</div>
                {footer ? <div className="modal-foot">{footer}</div> : null}
              </Drawer.Popup>
            </Drawer.Viewport>
          </Drawer.Portal>
        </Drawer.Root>
      </div>

      {/* DESKTOP: the centred Base UI Dialog (hidden on phone by the CSS gate below) */}
      <div className="hidden sm:block">
        <Dialog.Root
          open={open && !mobile}
          onOpenChange={onOpenChange}
          disablePointerDismissal={required}
        >
          <Dialog.Portal container={container}>
            <Dialog.Backdrop className="pm-dialog-overlay" data-desktop-only={desktopModal || undefined} />
            <Dialog.Viewport className="pm-dialog-viewport" data-desktop-only={desktopModal || undefined}>
              <Dialog.Popup data-desktop-only={desktopModal || undefined}
                className={`pm-dialog-content${className ? ` ${className}` : ''}`}
                aria-labelledby={resolvedTitleId}
                aria-describedby={undefined}
                style={{ maxWidth: SIZE_WIDTH[size] }}
              >
                <div className="modal-head">
                  <Dialog.Title className="modal-title" id={resolvedTitleId}>{title}</Dialog.Title>
                  {!required && <div className="modal-actions">
                    <Dialog.Close render={<Button type="button" variant="secondary" size="S" iconOnly className="modal-close" />} aria-label={closeLabel}><IconClose size={16} /></Dialog.Close>
                  </div>}
                </div>
                <div className="modal-body" data-flush={flushBody || undefined}>{children}</div>
                {footer ? <div className="modal-foot">{footer}</div> : null}
              </Dialog.Popup>
            </Dialog.Viewport>
          </Dialog.Portal>
        </Dialog.Root>
      </div>
    </ModalScope.Provider>
  );
}
