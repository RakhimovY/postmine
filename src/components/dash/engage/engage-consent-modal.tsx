'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { EngageConsentBody } from './engage-consent-body';
import styles from './engage-consent-modal.module.css';



export function EngageConsentModal({ open, onAccept, onDismiss }: {
  open: boolean;
  onAccept: () => Promise<boolean>;
  onDismiss: () => void;
}) {
  const t = useTranslations('dashboard.engage.consent');
  const [saving, setSaving] = useState(false);
  const accept = async () => {
    setSaving(true);
    await onAccept();
    setSaving(false);
  };
  return (
    <Modal
      open={open}
      title={t('title')}
      size="sm"
      closeLabel={t('close')}
      onClose={() => { if (!saving) onDismiss(); }}
      footer={<Button type="button" variant="primary" className={styles.accept} disabled={saving} aria-busy={saving || undefined} onClick={() => void accept()}>{t('accept')}</Button>}
    >
      <EngageConsentBody />
    </Modal>
  );
}
