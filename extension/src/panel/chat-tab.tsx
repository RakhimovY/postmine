import { useState } from 'react';
import { ChatHeaderSlot } from '../../../src/components/dash/chat/chat-header-slot';
import { ChatNavigationContext, type ChatNavigation } from '../../../src/components/dash/chat/chat-navigation';
import { ChatPanel } from '../../../src/components/dash/chat/chat-panel';
import styles from '../../../src/components/dash/composer/composer.module.css';
import { config } from '../protocol';
import { panelNavigate } from './panel-navigation';

 
export const chatNavigation: ChatNavigation = { href: (path) => config.websiteOrigin + path, open: panelNavigate };



export function ChatTab() {
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  return <ChatNavigationContext.Provider value={chatNavigation}>
    <ChatHeaderSlot.Provider value={actions}>
      <header className={styles.header}>
        <div className={styles.headerRow}>
          <span className={styles.headerSpacer} />
          <div ref={setActions} className={styles.chatActions} />
        </div>
      </header>
      <ChatPanel />
    </ChatHeaderSlot.Provider>
  </ChatNavigationContext.Provider>;
}
