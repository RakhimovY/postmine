'use client';

import { Check, CircleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ChatStep } from './chat-stream';
import styles from './chat.module.css';

/**
 * An answer's activity while its turn runs: one line per tool with its state. The lines leave with the turn; an answer shows
 * no step count afterwards.
 */
export function ChatSteps({ steps }: { steps: ChatStep[] }) {
  const t = useTranslations('chatPanel');
  return <ul className={styles.steps} aria-live="polite">
    {steps.length > 0 ? steps.map((step) => (
      <li key={step.tool} data-state={step.state}>
        {step.state === 'running' ? <span className={styles.activityDot} aria-hidden="true" />
          : step.state === 'failed' ? <CircleAlert size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
        {step.label}
      </li>
    )) : <li><span className={styles.activityDot} aria-hidden="true" />{t('working')}</li>}
  </ul>;
}
