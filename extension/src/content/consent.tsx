import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { EngageConsentBody, type ConsentBullet } from '../../../src/components/dash/engage/engage-consent-body';
import styles from '../../../src/components/dash/engage/engage-consent-modal.module.css';
import { Button } from '../../../src/components/ui/button';
import { DesktopOnlyProvider, Modal } from '../../../src/components/ui/modal';
import { notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import { publicReplySchema, type PublicReply } from '../protocol';

/** The shared four bullets; the web's limits bullet (subscription tiers) is not part of the extension consent. */
const BULLETS: readonly ConsentBullet[] = ['genuine', 'reviewAi', 'noAutomation', 'audit'];
/** One id for every consent failure this gate toasts, so a repeat replaces the toast instead of stacking. */
const TOAST_ID = 'extension-engage-consent';

/** A reply box: its input and the key of its mount. A re-created mount has a new key, so a pending action never outlives its box. */
export type ReplyBox = { input: HTMLElement; key: string };
/** The gate a pressed reply tool calls: resolves once the account's answer is known, or the gate already holds one. */
export type ConsentRequest = (box: ReplyBox, run: () => void) => Promise<void>;

/** The first AI reply action waiting for consent: the box it was pressed in, its owner, and the action to run after "I understand". */
type Pending = { box: ReplyBox; ownerId: string; run: () => void };

const ConsentContext = createContext<ConsentRequest | null>(null);

/** The page's consent gate, for a reply box's pressed tools. */
export function useReplyConsent(): ConsentRequest {
  const request = useContext(ConsentContext);
  // A reply box outside the gate would skip the consent check silently; fail loudly instead.
  if (request === null) throw new Error('useReplyConsent requires ReplyConsent');
  return request;
}

/** The recorded instant of a consent answer `{ acceptedAt }`, or null while the account has not consented. */
function recordedAt(reply: PublicReply): string | null {
  const body = reply.body;
  if (reply.status !== 200 || typeof body !== 'object' || body === null || !('acceptedAt' in body)) return null;
  return typeof body.acceptedAt === 'string' ? body.acceptedAt : null;
}



export function ReplyConsent({ container, ownerOf, refused, live, children }: {
  container: HTMLElement;
  /** The signed-in owner, or null when the caller has already told the user why. */
  ownerOf: () => Promise<string | null>;
  /** The failure table for a background answer: true when it handled the failure. */
  refused: (reply: PublicReply) => boolean;
  /** Whether a reply box is still a live mount (signed in and setup complete, attached, the same mount). */
  live: (box: ReplyBox) => boolean;
  children: ReactNode;
}) {
  const t = useTranslations('dashboard.engage.consent');
  const [pending, setPending] = useState<Pending | null>(null);
  const [saving, setSaving] = useState(false);
  const checking = useRef(false);
  const open = pending !== null && live(pending.box);
  // The layer takes pointer events only while the modal is open; otherwise the reply page underneath stays clickable.
  useLayoutEffect(() => {
    if (!open) return;
    container.setAttribute('data-open', '');
    return () => container.removeAttribute('data-open');
  }, [container, open]);

  async function request(box: ReplyBox, run: () => void): Promise<void> {
    if (checking.current || open) return;
    if (pending !== null) setPending(null);
    checking.current = true;
    try {
      const ownerId = await ownerOf();
      if (!ownerId) return;
      const reply = publicReplySchema.parse(await chrome.runtime.sendMessage({ type: 'CONSENT_STATUS', ownerId }));
      if (recordedAt(reply) !== null) {
        if (live(box)) run();
      } else if (reply.status === 200) {
        if (live(box)) setPending({ box, ownerId, run });
      } else if (!refused(reply)) {
        notify({ type: 'error', title: en.dashboard.composer.ai.failed, id: TOAST_ID });
      }
    } catch {
      notify({ type: 'error', title: en.dashboard.composer.ai.failed, id: TOAST_ID });
    } finally {
      checking.current = false;
    }
  }

  async function accept() {
    if (pending === null || saving) return;
    setSaving(true);
    try {
      const reply = publicReplySchema.parse(await chrome.runtime.sendMessage({ type: 'CONSENT_ACCEPT', ownerId: pending.ownerId }));
      if (recordedAt(reply) !== null) {
        setPending(null);
        if (live(pending.box)) pending.run();
      } else if (!refused(reply)) {
        notify({ type: 'error', title: t('saveFailed'), id: TOAST_ID });
      }
    } catch {
      notify({ type: 'error', title: t('saveFailed'), id: TOAST_ID });
    } finally {
      setSaving(false);
    }
  }

  function close() {
    if (!saving) setPending(null);
  }

  const modal = (
    <DesktopOnlyProvider>
      <Modal open={open} title={t('extension.title')} size="sm" closeLabel={t('close')} container={container} onClose={close}
        footer={<Button type="button" variant="primary" className={styles.accept} disabled={saving} aria-busy={saving || undefined} onClick={() => void accept()}>{t('accept')}</Button>}>
        <EngageConsentBody intro={t('extension.intro')} bullets={BULLETS} />
      </Modal>
    </DesktopOnlyProvider>
  );
  return <ConsentContext.Provider value={request}>{children}{modal}</ConsentContext.Provider>;
}
