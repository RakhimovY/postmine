'use client';

import { useTranslations } from 'next-intl';
import { EXCLUDE_TOPICS, type ExcludeTopic } from '@/lib/feeds/presets';
import { Switch } from '@/components/ui/switch';
import styles from './feeds.module.css';


export function FeedExclusions({ value, disabled, pending, onChange }: { value: ExcludeTopic[]; disabled?: boolean; pending?: string | null; onChange: (value: ExcludeTopic[], topic: ExcludeTopic) => void }) {
  const t = useTranslations('dashboard.feeds');
  return (
    <div className={styles.sheetRows}>
      {EXCLUDE_TOPICS.map((topic) => <Switch key={topic} labelFirst checked={value.includes(topic)} label={t(`topics.${topic}`)} disabled={disabled} busy={pending === topic}
        onChange={(next) => onChange(EXCLUDE_TOPICS.filter((item) => item === topic ? next : value.includes(item)), topic)} />)}
    </div>
  );
}
