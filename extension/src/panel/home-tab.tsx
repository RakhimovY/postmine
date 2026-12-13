import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { HomeScreen } from '../../../src/components/dash/home/home-screen';
import { HomeMissions, HomeMissionsScope } from '../../../src/components/dash/home/missions/home-missions';
import { LowCreditBanner } from '../../../src/components/dash/home/low-credit-banner';
import { createHomeClient } from '../../../src/components/dash/home/home-client';
import { captureHomeNavigationActivation, type HomeNavigationActivation } from '../../../src/components/dash/home/use-home';
import { EngageConsentProvider } from '../../../src/components/dash/engage/engage-consent-provider';
import { HomeSkeleton } from '../../../src/components/dash/home/home-skeleton';
import { cachedFirstSteps, missionsStore, useMissions } from '../../../src/components/dash/home/missions/missions-store';
import { useComposerSurface } from '../../../src/components/dash/composer/composer-surface';
import { useDashNavigation } from '../../../src/components/dash/dash-navigation';
import { useProductsScope } from '../../../src/components/context/products/product-model';
import { dismissToast, notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import type { PublicIdentity } from '../protocol';
import { panelHomeAddress } from './home-address';

/** The Home project-read failure: one toast whose Retry reads again. */
const HOME_PROJECT_TOAST = { id: 'extension-home-load', title: en.dashboard.home.errors.read };



export function useDefaultProjectId(toast: { id: string; title: string } = HOME_PROJECT_TOAST): string | null {
  const [projectId, setProjectId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const failed = () => {
      if (!current) return;
      notify({ type: 'error', id: toast.id, title: toast.title, duration: Infinity,
        action: { label: en.dashboard.home.retry, onClick: () => { dismissToast(toast.id); setAttempt((n) => n + 1); } } });
    };
    void fetch('/api/projects', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('projects_unavailable');
        return (await response.json()) as { defaultProjectId: string | null };
      })
      .then((body) => { if (body.defaultProjectId) { if (current) setProjectId(body.defaultProjectId); } else failed(); })
      .catch(failed);
    return () => { current = false; };
  }, [attempt, toast]);
  return projectId;
}

/** A slow missions read gives up after this long, so a hung request cannot strand the first frame. */
const MISSIONS_GATE_MS = 3_000;

/** The Home tab: the website's Home screen in the panel's dash shell, with the same requests and states. The first frame stays on its skeleton until the project and the missions read are known, so the applicable layout never swaps. */
export function HomePage({ identity }: { identity: PublicIdentity }) {
  const projectId = useDefaultProjectId(HOME_PROJECT_TOAST);
  const missions = useMissions();
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setGaveUp(true), MISSIONS_GATE_MS);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => missionsStore.setOwner(identity.id), [identity.id]);
  const missionsKnown = missions.read.status === 'ready' || missions.read.status === 'error';
  if (!projectId || !(missionsKnown || gaveUp)) return <HomeSkeleton firstSteps={cachedFirstSteps(identity.id)} />;
  return <HomeBody identity={identity} activeProjectId={projectId} />;
}

function HomeBody({ identity, activeProjectId }: { identity: PublicIdentity; activeProjectId: string }) {
  const composer = useComposerSurface();
  const { mobileProfile, profileName, profileHandle, selectNavItem } = useDashNavigation();
  useProductsScope(activeProjectId);
  const scope = JSON.stringify([identity.id, activeProjectId]);
  // A Home selection is a navigation to Home, as a website Home click is: the entry issues for the tab the user opened.
  const [navigation, setNavigation] = useState<HomeNavigationActivation | null>(() =>
    panelHomeAddress.isHome() ? captureHomeNavigationActivation(identity.id, activeProjectId) : null);
  useEffect(() => panelHomeAddress.subscribe(() => {
    if (panelHomeAddress.isHome()) setNavigation(captureHomeNavigationActivation(identity.id, activeProjectId));
  }), [identity.id, activeProjectId]);
  const setHomeScope = composer?.setHomeScope;
  useLayoutEffect(() => {
    setHomeScope?.(scope);
    return () => setHomeScope?.(null);
  }, [setHomeScope, scope]);
  // A new client per project: useHome keys its session by the scope, and a fresh client per render would rebuild it.
  const client = useMemo(() => createHomeClient(fetch, activeProjectId), [activeProjectId]);
  return <EngageConsentProvider acceptedAt={null}>
    <LowCreditBanner />
    <HomeMissionsScope authUserId={identity.id} />
    {composer ? <HomeScreen authUserId={identity.id} activeProjectId={activeProjectId} initialHomeAnalyticsHistory={null}
      navigationActivation={navigation} composer={composer} missionSlot={<HomeMissions />} homeAddress={panelHomeAddress} client={client}
      viewer={{ projectId: activeProjectId, avatarUrl: mobileProfile.avatarUrl, initials: mobileProfile.initials,
        verified: mobileProfile.verified, name: profileName, handle: profileHandle ?? null }}
      onOpenQueue={() => selectNavItem('queue')} /> : null}
  </EngageConsentProvider>;
}
