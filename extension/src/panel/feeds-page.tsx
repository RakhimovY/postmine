import { useEffect, useState } from 'react';
import { FeedsScreen } from '../../../src/components/dash/feeds/feeds-screen';
import { FeedsPageSkeleton } from '../../../src/components/dash/feeds/feeds-page-skeleton';
import { feedsShapeMode, type FeedsShapeMode } from '../../../src/components/dash/feeds/feeds-shape';
import { feedsRequest, type FeedsListResponse } from '../../../src/components/dash/feeds/feeds-api';
import { EngageConsentProvider } from '../../../src/components/dash/engage/engage-consent-provider';
import { TAB_MEMORY_MS, TabMemoryOwner, useTabMemory, type TabMemory } from '../../../src/components/dash/tab-memory';
import { useContextSections } from '../../../src/components/context/use-context-sections';
import { useProductsScope } from '../../../src/components/context/products/product-model';
import { feedPreselection } from '../../../src/lib/onboarding/feed-preselection';
import type { PublicIdentity } from '../protocol';
import { useDefaultProjectId } from './home-tab';
import { useConnections } from '../../../src/components/connections/use-connections';

/** The Feeds tab: the website's Feeds screen for the owner's default project, inside the panel's dash shell (phone layout, same skeleton and loads). */
export function FeedsPage({ identity }: { identity: PublicIdentity }) {
  const projectId = useDefaultProjectId();
  // The website addresses the active feed as ?feed= inside view=feeds; the panel document carries that view, so the address stays in the panel.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('view') === 'feeds') return;
    url.searchParams.set('view', 'feeds');
    window.history.replaceState(window.history.state, '', url);
  }, []);
  if (!projectId) return <FeedsPageSkeleton mode={null} />;
  // The website keys its Feeds screen by the owner and project tab memory; the panel shares that memory the same way.
  return <TabMemoryOwner authUserId={identity.id} activeProjectId={projectId}><FeedsBody activeProjectId={projectId} /></TabMemoryOwner>;
}

/** The first-frame shape from the stored feed count. It reads GET /api/feeds through the tab memory the Feeds list reads, so it adds no request. */
function useFeedsShapeMode(memory: TabMemory | null): FeedsShapeMode | null {
  const [mode, setMode] = useState<FeedsShapeMode | null>(null);
  useEffect(() => {
    if (!memory) return;
    let current = true;
    // A failed read is the Feeds list's own error to show; the shape stays unknown here.
    void memory.read('feeds', [], TAB_MEMORY_MS, () => feedsRequest<FeedsListResponse>('/api/feeds', { method: 'GET' }))
      .then((body) => { if (current) setMode(feedsShapeMode(body.feeds.length)); })
      .catch(() => {});
    return () => { current = false; };
  }, [memory]);
  return mode;
}

function FeedsBody({ activeProjectId }: { activeProjectId: string }) {
  // The connected X account keys the screen: a switch of account remounts it, as the website's dashboard does. The screen waits for the account, so its key never changes under rendered content.
  const connections = useConnections();
  if (!connections.settled) return <FeedsPageSkeleton mode={null} />;
  return <FeedsLoaded key={connections.connections.x?.xConnection?.externalUserId ?? 'none'} activeProjectId={activeProjectId} />;
}

function FeedsLoaded({ activeProjectId }: { activeProjectId: string }) {
  const memory = useTabMemory();
  const mode = useFeedsShapeMode(memory);
  useProductsScope(activeProjectId);
  const context = useContextSections(activeProjectId, 'feeds');
  if (!context.sections && !context.failed) return <FeedsPageSkeleton mode={mode} />;
  // Reply composers inside a feed post need the account consent provider, as on the website; acceptedAt null rechecks the server on a reply.
  return <EngageConsentProvider acceptedAt={null}>
    <FeedsScreen activeProjectId={activeProjectId} initialMode={mode} initialPresetSlugs={context.sections ? feedPreselection(context.sections.interests) : []} />
  </EngageConsentProvider>;
}
