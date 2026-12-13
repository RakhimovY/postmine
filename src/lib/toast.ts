

import { createElement, useEffect, type ComponentProps, type ReactNode } from 'react';
import { Toaster as SonnerToaster, toast as sonnerToast } from 'sonner';
import { ToastCard } from '@/components/ui/toast-card';

export type ToastType = 'success' | 'error' | 'warning' | 'info' | 'loading';

export type ToastAction = {
  label: string;
  onClick: () => void;
};

export type ToastInput = {
  /** Declared severity. The rendered icon follows this and nothing else. */
  type: ToastType;
  title: string;
  /**
   * Optional muted second line. A node is allowed so copy that needs a formatter (a localized
   * instant, for instance) formats INSIDE the card, when the card actually renders, instead of
   * forcing every caller - and every test double of every caller - to own a formatter.
   */
  description?: ReactNode;
  action?: ToastAction;
  /**
   * Dedupe + dismissal handle. Two raises with the same id are ONE toast; omit it only for feedback
   * that may legitimately stack.
   */
  id?: string;
  /** Milliseconds. `Infinity` keeps the card until the user dismisses or acts on it. */
  duration?: number;
};

/**
 * Sonner keeps no replay buffer: a toast published before its `Toaster` subscribes is dropped. While no
 * host is subscribed, each raise is also recorded here under its event id, and the host re-issues it
 * once it mounts - unless the event was dismissed or re-raised since (its handle no longer shows it).
 */
let hostMounted = false;
const undelivered = new Map<string, { handle: string; send: () => void }>();

function flushUndelivered(): void {
  for (const [eventId, { handle, send }] of undelivered) {
    if (currentHandle.get(eventId) === handle) send();
  }
  undelivered.clear();
}

/**
 * The vendor host, marking when it subscribes. The effect runs after the vendor's own subscription (a
 * child's effect runs before its parent's), so `hostMounted` means a subscriber exists.
 */
function SubscribedVendorHost(props: ComponentProps<typeof SonnerToaster>) {
  useEffect(() => {
    hostMounted = true;
    flushUndelivered();
    return () => {
      hostMounted = false;
    };
  }, []);
  return createElement(SonnerToaster, props);
}

/** The vendor host element, re-exported so `ToastHost` needs no vendor import of its own. */
export { SubscribedVendorHost as VendorToastHost };



const MAX_ACTIVE_TOASTS = 3;

/** Active product event ids, oldest first. An event appears once however often it is re-raised. */
const activeIds: string[] = [];
/**
 * The vendor handle currently showing each event. The PRODUCT event id is stable - callers dedupe
 * and dismiss by it - but every RAISE gets its own handle, so a dismissal can only ever target the
 * raise that issued it.
 *
 * That separation is what makes retirement safe regardless of timing. A recovery that re-raises its
 * event after awaits (the real chat Retry and calendar Undo both discard their operation and report
 * only once it settles) used to race the retirement of the card that launched it; now the
 * retirement names the OLD handle, which the replacement no longer owns.
 */
const currentHandle = new Map<string, string>();
/** Monotonic across the session: a handle is never reused, so a stale guard cannot pass twice. */
let handleSequence = 0;
let autoEventId = 0;

function forget(eventId: string): void {
  const at = activeIds.indexOf(eventId);
  if (at !== -1) activeIds.splice(at, 1);
  currentHandle.delete(eventId);
}

/** Retires whichever raise is currently showing this event. */
function dismissEvent(eventId: string): void {
  const handle = currentHandle.get(eventId);
  forget(eventId);
  if (handle) sonnerToast.dismiss(handle);
}

/** Raise exactly one toast for one event. Returns the event id, for programmatic dismissal. */
export function notify({ type, title, description, action, id, duration }: ToastInput): string {
  // Every event carries an id, generated when the caller has no natural one, so the bound and the
  // replacement logic below are deterministic rather than dependent on a vendor-internal counter.
  const eventId = id ?? `pm-toast:${(autoEventId += 1)}`;
  if (!activeIds.includes(eventId)) {
    while (activeIds.length >= MAX_ACTIVE_TOASTS) dismissEvent(activeIds[0]);
    activeIds.push(eventId);
  }
  const superseded = currentHandle.get(eventId);
  const handle = `${eventId}#${(handleSequence += 1)}`;
  currentHandle.set(eventId, handle);
  // A re-raise replaces its event by retiring the row it is replacing - never the new one.
  if (superseded) sonnerToast.dismiss(superseded);

  /**
   * Forgets the event only while THIS raise is the one showing it. A stale callback - the raise a
   * replacement superseded - must never forget the replacement's event.
   */
  const forgetThisRaise = () => {
    if (currentHandle.get(eventId) === handle) forget(eventId);
  };

  /** Retires this raise, and the event with it only while this raise is still the one showing. */
  const retireThisRaise = () => {
    forgetThisRaise();
    sonnerToast.dismiss(handle);
  };

  const send = () => sonnerToast.custom(
    () => createElement(ToastCard, {
      // Keyed by the handle, so a replacement mounts a fresh card and its recovery is actionable
      // instead of inheriting the previous card's one-click latch.
      key: handle,
      type,
      title,
      description,
      action: action && {
        label: action.label,
        onClick: () => {
          try {
            action.onClick();
          } finally {
            // The card the user acted on always retires. It names its OWN handle, so a replacement
            // raised later - synchronously or after any number of awaits - is untouched.
            retireThisRaise();
          }
        },
      },
      onDismiss: retireThisRaise,
    }),
    {
      id: handle,
      duration,
      dismissible: type !== 'loading',
      onAutoClose: forgetThisRaise,
       
      // calls this on a native swipe (`sonner/dist/index.mjs:707`), on programmatic deletion
      // (`:622` - including our own `sonnerToast.dismiss` and a vendor-wide dismiss-all) and on its
      // own close button (`:785`, unused here because the card is custom `jsx`); the auto-close
      // timer has its own callback (`:601`). Without it a swiped row left its event ACTIVE, so the
      // next raise over capacity evicted a still-visible card instead of the freed slot.
      // It must NOT call `sonnerToast.dismiss`: the row is already being deleted, and the card
      // action, our close control and `dismissToast` each retire their own handle.
      onDismiss: forgetThisRaise,
    },
  );
  send();
  if (!hostMounted) undelivered.set(eventId, { handle, send });
  return eventId;
}

/** Dismiss an event early by the id passed to (or returned by) `notify`. */
export function dismissToast(id: string): void {
  dismissEvent(id);
}
