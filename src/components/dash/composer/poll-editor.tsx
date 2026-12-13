'use client';

import { Clock, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { DurationPicker } from '@/components/ui/duration-picker';
import { useTranslations } from 'next-intl';
import type { ComposerPoll } from './composer-client';
import { POLL_CHOICE_LIMIT, POLL_MAX_CHOICES, POLL_MAX_MINUTES, POLL_MIN_MINUTES } from './composer-model';
import styles from './composer.module.css';

/** A new poll: two blank choices ending in one day, the reference default. */
export const NEW_POLL: ComposerPoll = { options: ['', ''], durationMinutes: 1440 };



export function PollEditor({ poll, onChange, onRemove }: { poll: ComposerPoll; onChange: (poll: ComposerPoll) => void; onRemove: () => void }) {
  const t = useTranslations('dashboard.composer.poll');

  return (
    <div className={styles.poll} data-composer-poll>
      <div className={styles.pollHead}>
        <span className={styles.pollTitle}>{t('title')}</span>
        <Hint label={t('removePoll')}>
          <Button variant="icon" size="S" aria-label={t('removePoll')} onClick={onRemove}>
            <X size={16} aria-hidden="true" />
          </Button>
        </Hint>
      </div>
      {poll.options.map((option, index) => (
        <div key={index} className={styles.pollField}>
          <input
            className={styles.pollInput}
            placeholder={t('choice', { number: index + 1 })}
            aria-label={t('choice', { number: index + 1 })}
            maxLength={POLL_CHOICE_LIMIT}
            value={option}
            onChange={(event) => onChange({ ...poll, options: poll.options.map((item, at) => (at === index ? event.currentTarget.value : item)) })}
          />
          <span className={styles.pollCounter} aria-hidden="true">{[...option].length}/{POLL_CHOICE_LIMIT}</span>
        </div>
      ))}
      <div className={styles.pollFoot}>
        <Button variant="inline" disabled={poll.options.length >= POLL_MAX_CHOICES} onClick={() => onChange({ ...poll, options: [...poll.options, ''] })}>
          <Plus size={16} aria-hidden="true" />
          <span>{t('addChoice')}</span>
        </Button>
        <DurationPicker
          label={t('pollLength')}
          leadingIcon={<Clock size={16} aria-hidden="true" />}
          value={poll.durationMinutes}
          min={POLL_MIN_MINUTES}
          max={POLL_MAX_MINUTES}
          onChange={(durationMinutes) => onChange({ ...poll, durationMinutes })}
        />
      </div>
    </div>
  );
}
