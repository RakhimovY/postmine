'use client';

import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { ChatIcon } from './chat-icon';
import styles from './chat.module.css';

/** The "PostMine AI" button under Create a post in the sidebar. Collapsed, it is the icon with its name as a tooltip. */
export function ChatSidebarLauncher({ collapsed, onOpen }: { collapsed: boolean; onOpen: () => void }) {
  const t = useTranslations('chatPanel');
  return <Hint label={t('launcher')} side="right" disabled={!collapsed}>
    <Button type="button" variant="primary" size="L" className={`${styles.rising} ${styles.sidebarLauncher}`}
      aria-label={t('launcher')} onClick={onOpen}>
      <ChatIcon size={20} />
      <span className={styles.launcherLabel}>{t('launcher')}</span>
    </Button>
  </Hint>;
}

/** The centre of the phone bottom bar: opens the panel on Chat. */
export function ChatTabbarLauncher({ active, onOpen }: { active: boolean; onOpen: () => void }) {
  const t = useTranslations('chatPanel');
  return <Button type="button" variant="fab" className={`dash-create-fab ${styles.rising} ${styles.mobileChatLauncher}`}
    aria-label={t('launcher')} aria-current={active ? 'page' : undefined} data-active={active || undefined} onClick={onOpen}>
    <ChatIcon size={20} />
    <span className={styles.tabbarLabel}>{t('launcher')}</span>
  </Button>;
}
