'use client';

import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
import { Switch } from '@/components/ui/switch';
import type { ComposerPart } from './composer-client';
import styles from './composer.module.css';

const PAID_PARTNERSHIP_HELP = 'https://help.x.com/en/rules-and-policies/paid-partnerships-policy';

 
export function DisclosuresDialog({ part, onChange, onClose }: {
  part: ComposerPart | null;
  onChange: (disclosures: ComposerPart['disclosures']) => void;
  onClose: () => void;
}) {
  const t = useTranslations('dashboard.composer.disclosures');
  const value = part?.disclosures ?? { paidPartnership: false, madeWithAi: false };
  const row = (key: keyof ComposerPart['disclosures'], title: string, body: React.ReactNode) => (
    <div className={styles.switchRow}>
      <span className={styles.switchText}>
        <span className={styles.switchTitle}>{title}</span>
        <span className={styles.switchBody}>{body}</span>
      </span>
      <Switch hideLabel label={title} checked={value[key]} onChange={(next) => onChange({ ...value, [key]: next })} />
    </div>
  );
  return (
    <Modal open={part !== null} title={t('title')} onClose={onClose} closeLabel={t('close')}>
      {row('paidPartnership', t('paidPartnership'), <>
        {t('paidPartnershipBody')}{' '}
        <a href={PAID_PARTNERSHIP_HELP} target="_blank" rel="noreferrer">{t('learnMore')}</a>
      </>)}
      {row('madeWithAi', t('madeWithAi'), t('madeWithAiBody'))}
    </Modal>
  );
}
