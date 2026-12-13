import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { DashPageSlotsOwner } from '../../../src/components/dash/dash-app-shell';
import { useDashNavigation } from '../../../src/components/dash/dash-navigation';
import { EngageConsentProvider } from '../../../src/components/dash/engage/engage-consent-provider';
import type { FeedViewer } from '../../../src/components/dash/engage/reply-block';
import type { ReplyDraft } from '../../../src/components/dash/engage/reply-store';
import { MentionsLoadingList, MentionsSection } from '../../../src/components/dash/posts/replies/mentions-section';
import { useReplies } from '../../../src/components/dash/posts/replies/use-replies';
import styles from '../../../src/components/dash/posts/posts-workspace-mount.module.css';
import { dismissToast, notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import { useDefaultProjectId } from './home-tab';
import { useConnections } from '../../../src/components/connections/use-connections';
import { TabMemoryOwner } from '../../../src/components/dash/tab-memory';
import type { PublicIdentity } from '../protocol';

const PROJECT_TOAST = { id: 'extension-mentions-project', title: en.dashboard.postsV3.replies.loadErrorToast };
const ACCOUNT_TOAST = { id: 'extension-mentions-account', title: en.dashboard.postsV3.replies.loadErrorToast };

/** The connected X account's paid tier (GET /api/replies/account). A failed read is one toast whose Retry reads again. */
function useReplyAccountTier(toast: { id: string; title: string }): boolean | null {
  const [verified, setVerified] = useState<boolean | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const failed = () => {
      if (!current) return;
      notify({ type: 'error', id: toast.id, title: toast.title, duration: Infinity,
        action: { label: en.dashboard.home.retry, onClick: () => { dismissToast(toast.id); setAttempt((n) => n + 1); } } });
    };
    void fetch('/api/replies/account', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('account_unavailable');
        return (await response.json()) as { verified: boolean };
      })
      .then((body) => { if (current) setVerified(body.verified); })
      .catch(failed);
    return () => { current = false; };
  }, [attempt, toast]);
  return verified;
}

/** The Mentions tab: the website's Mentions section for the owner's default project, inside the panel's dash shell. */
export function MentionsPage({ identity, active = true }: { identity: PublicIdentity; active?: boolean }) {
  const projectId = useDefaultProjectId(PROJECT_TOAST);
  const verified = useReplyAccountTier(ACCOUNT_TOAST);
  if (!projectId || verified === null) return <MentionsLoadingList />;
  // The website's posts workspace keeps Mentions in the owner and project tab memory, so the sync freshness is shared the same way.
  return <TabMemoryOwner authUserId={identity.id} activeProjectId={projectId}>
    <MentionsBody projectId={projectId} verified={verified} active={active} />
  </TabMemoryOwner>;
}

function MentionsBody({ projectId, verified, active }: { projectId: string; verified: boolean; active: boolean }) {
  const connections = useConnections();
  // A failed account read is one toast whose Retry reads again; the inbox never opens without the account, so its freshness key is never silently absent.
  const failed = connections.error && !connections.hasValue;
  useEffect(() => {
    if (!failed) return;
    const id = 'extension-mentions-connections';
    notify({ type: 'error', id, title: en.dashboard.postsV3.replies.loadErrorToast, duration: Infinity,
      action: { label: en.dashboard.home.retry, onClick: () => { dismissToast(id); connections.refetch(); } } });
  }, [failed, connections.refetch]);
  // The connected account is the Mentions freshness key and the reply author identity. The inbox opens once it is known, so the first open's sync is keyed like every later open.
  if (!connections.settled || failed) return <MentionsLoadingList />;
  return <MentionsInbox projectId={projectId} verified={verified} active={active} accountKey={connections.connections.x?.xConnection?.externalUserId ?? null} />;
}

function MentionsInbox({ projectId, verified, active, accountKey }: { projectId: string; verified: boolean; active: boolean; accountKey: string | null }) {
  const t = useTranslations('dashboard.postsV3');
  const navigation = useDashNavigation();
  const { profileName, profileHandle, mobileProfile } = navigation;
  const replies = useReplies({
    messages: {
      loadError: t('replies.loadErrorToast'),
      syncError: t('replies.syncErrorTitle'),
      syncLimit: t('replies.syncLimitTitle'),
    },
    accountKey,
    defaultPeriod: 'all',
  });
  // The panel's owner is the identity the website's Posts workspace reads from the connected X account (name, handle, avatar).
  const drafts = useMemo(() => new Map<string, ReplyDraft>(), []);
  // The paid tier comes from the account route, so the reply editor applies the account's own limit (25K or 280).
  const viewer = useMemo<FeedViewer>(() => ({
    projectId,
    avatarUrl: mobileProfile.avatarUrl,
    initials: (profileName || profileHandle || '').slice(0, 2).toUpperCase(),
    verified,
    drafts,
    name: profileName || null,
    handle: profileHandle ?? null,
  }), [projectId, mobileProfile.avatarUrl, verified, profileName, profileHandle, drafts]);
  const ownAuthor = useMemo(() => ({
    id: accountKey,
    name: profileName || null,
    handle: profileHandle ?? null,
    avatarUrl: mobileProfile.avatarUrl,
  }), [accountKey, profileName, profileHandle, mobileProfile.avatarUrl]);
  // A hidden tab is offstage: its polling and chain stop, as the website's posts workspace does for a page it does not show.
  useLayoutEffect(() => { replies.setActive(active, !active); }, [replies.setActive, active]);
  return <EngageConsentProvider acceptedAt={null}>
    <DashPageSlotsOwner owns={active}>
      <div className={styles.repliesScopeRoot}>
        <MentionsSection controller={replies} viewer={viewer} ownAuthor={ownAuthor} />
      </div>
    </DashPageSlotsOwner>
  </EngageConsentProvider>;
}
