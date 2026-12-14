import { isSelfHostOriginPair } from '@/lib/csp';
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { ComposerProvider, ComposerColumn, useComposerSurface, type ComposerHostNavigation } from '../../../src/components/dash/composer/composer-surface';
import { createComposerClient } from '../../../src/components/dash/composer/composer-client';
import { createAiDetector } from '../../../src/components/dash/composer/ai-detection-client';
import { AiCreditRefusalBanner, AiCreditUsageProvider } from '../../../src/components/dash/ai-credit-usage';
import { CreditsPill } from './credits-pill';
import { IconXLogo } from '../../../src/components/app/icons';
import { Skeleton } from '../../../src/components/ui/skeleton';
import { Button } from '../../../src/components/ui/button';
import { DesktopOnlyProvider } from '../../../src/components/ui/modal';
import { ToastHost } from '../../../src/components/ui/toaster';
import { notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import composerStyles from '../../../src/components/dash/composer/composer.module.css';
import { authStatusSchema, config, publicReplySchema, type AuthStatus, type PublicIdentity } from '../protocol';
import { extensionFetch, routeWebsiteApiFetch, setTransportOwner } from '../platform/transport';
import { extensionDictation } from '../platform/dictation';
import { DictationSurface } from '../../../src/components/dash/composer/dictation/dictation-button';
import { setProductsTransport } from '../../../src/components/context/products/product-model';
import { clearPostStudioLists, setPostStudioTransport } from '../../../src/components/dash/post-studio/studio-lists';
import { clearWriters } from '../../../src/components/dash/post-studio/writers-store';
import { useDailyEnsure } from '../../../src/components/dash/post-studio/daily-ensure';
import './host.css';
import { listenForPanelHandshake } from '../panel-handshake';
import { watchDialogs } from './dialog-overlay';
import { productsTransport } from './products-transport';
import { openProductsBlock } from '../../../src/components/context/products/open-products-context';
import { PANEL_TAB_KEY, PANEL_TABS, PanelTabRow, type PanelTabId } from './tabs';
import { setQueueTransport } from '../../../src/components/dash/queue/queue-client';
import { queueTransport } from './queue-transport';
import { selectPanelAddress } from './home-address';
import { AccountMenu } from './account-menu';
import { ChatTab } from './chat-tab';
import { PanelDashShell, NAV_PATHS, registerPanelRouter } from './dash-shell';
import { composerHostNavigation, openExternal, openWebsite } from './panel-navigation';
import type { DashNavItem } from '../../../src/components/dash/dash-app-shell';
import { PORTAL_HREF, type BillingSnapshot } from '../../../src/components/billing/billing-state';
import { setBillingRefresh, setCheckoutNavigation } from '../../../src/components/billing/leave-site';

const BILLING_PAGES: Readonly<Record<string, true>> = isSelfHostOriginPair() ? {} : { account: true, billing: true, pricing: true };
// Install before React commits/effects: the content script hands off at iframe load.
const handshake = Promise.withResolvers<MessagePort>();
let parentPort: MessagePort | null = null;
listenForPanelHandshake((port) => { parentPort = port; handshake.resolve(port); });
function sendPanelMessage<T = unknown>(message: unknown): Promise<T> {
  return chrome.runtime.sendMessage<T>(message).then((reply) => {
    if (reply && typeof reply === 'object' && 'status' in reply && reply.status === 403)
      parentPort?.postMessage({ type: 'PANEL_LOST' });
    return reply;
  });
}

setProductsTransport(productsTransport(extensionFetch));
setPostStudioTransport((path, init) => extensionFetch(path, init));
setQueueTransport(queueTransport(extensionFetch));
routeWebsiteApiFetch();
setCheckoutNavigation(openExternal);

function NativeComposer({ identity, active, showColumn, onOpenComposer, onOpenContext, onHostNavigate, children }: { identity: PublicIdentity; active: boolean; showColumn: boolean; onOpenComposer: () => void; onOpenContext: () => void; onHostNavigate: ComposerHostNavigation; children: ReactNode }) {
  const dependencies = useMemo(() => {
    const fetchOwned = (input: RequestInfo | URL, init?: RequestInit) => extensionFetch(input, init, identity.id);
    return { client: createComposerClient(fetchOwned), detector: createAiDetector(fetchOwned) };
  }, [identity.id]);
  return <ComposerProvider identity={{ name: identity.name, handle: identity.handle, avatarUrl: identity.avatarUrl, userId: identity.id,
      initials: identity.name.trim().split(/\s+/).map((word) => word[0] ?? '').slice(0, 2).join('') }}
    {...dependencies} onHostNavigate={onHostNavigate} onOpenContext={onOpenContext} onOpenComposer={onOpenComposer} dictation={extensionDictation}>
    <OpenNativeComposer />
    {showColumn ? <DesktopOnlyProvider><div className="extension-native" hidden={!active}><AiCreditRefusalBanner /><ComposerColumn presentation="sidebar" phoneToolbar /></div></DesktopOnlyProvider> : null}
    {children}
  </ComposerProvider>;
}
function OpenNativeComposer() {
  const controller = useComposerSurface();
  const setOpen = controller?.setOpen;
  useLayoutEffect(() => { setOpen?.(true); }, [setOpen]);
  return null;
}
 
function ComposerStartupSkeleton() {
  return <div className="extension-startup extension-composer-startup" aria-busy="true" data-composer-startup-skeleton>
    <aside className={composerStyles.column} data-open="true" data-composer-presentation="sidebar" aria-hidden="true">
      <div className={composerStyles.panel}>
        <header className={composerStyles.header}>
          <div className={composerStyles.headerRow}>
            <span className={composerStyles.headerSpacer} />
            <Skeleton width={58} height={28} radius={8} />
            <Skeleton width={110} height={28} radius={8} />
            <Skeleton width={68} height={28} radius={8} />
          </div>
        </header>
        <div className={composerStyles.headerDivider} />
        <div className={composerStyles.tabs}>
          <div className="extension-skel-tabs">
            <Skeleton width={74} height={16} radius={4} />
            <Skeleton width={46} height={16} radius={4} />
            <Skeleton width={80} height={16} radius={4} />
            <Skeleton width={53} height={16} radius={4} />
          </div>
        </div>
        <div className={composerStyles.body} data-composer-body="compose">
          <div className="extension-skel-editor">
            <Skeleton width={40} height={40} radius="50%" />
            <Skeleton width={140} height={16} radius={4} />
          </div>
          <div className="extension-skel-toolbar">
            {Array.from({ length: 10 }, (_, index) => <Skeleton key={index} width={24} height={18} radius={4} />)}
          </div>
        </div>
        <div className={composerStyles.footer}><div className={composerStyles.footerInner}><Skeleton width={200} height={14} radius={4} /></div></div>
      </div>
    </aside>
  </div>;
}
function Panel() {
  const [registered, setRegistered] = useState(false);
  const [status, setStatus] = useState<AuthStatus | null>(null);
  useDailyEnsure(status?.state === 'signed_in' ? status.identity?.id ?? null : null);
  useEffect(() => {
    let disposed = false;
    void handshake.promise.then((port) => {
      if (disposed) { port.close(); return; }
      setRegistered(true);
    });
    return () => { disposed = true; };
  }, []);
  useEffect(() => () => { parentPort?.close(); parentPort = null; }, []);
  const [owner, setOwner] = useState<PublicIdentity | null>(null);
  const previousOwner = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [probing, setProbing] = useState(false);
  const probeRef = useRef<(() => Promise<void>) | null>(null);
  const [tab, setTab] = useState<PanelTabId>('composer');
  // The saved tab is read from chrome.storage in an effect: until it resolves the first frame is the tab row alone, never the Composer's skeleton.
  const [restoredTab, setRestoredTab] = useState(false);
  // A tab mounts on its first open and then stays mounted but hidden: its drafts and scroll survive a switch.
  const [mounted, setMounted] = useState<ReadonlySet<PanelTabId>>(() => new Set<PanelTabId>(['composer']));
  const selectTab = useCallback((id: PanelTabId) => {
    if (isSelfHostOriginPair() && (id === 'billing' || id === 'pricing')) id = 'account';
    setTab(id);
    selectPanelAddress(id);
    setMounted((previous) => previous.has(id) ? previous : new Set(previous).add(id));
    // The icon row's tab is restored on reopen; a hidden page is opened from the avatar menu and is not.
    if (PANEL_TABS.some((entry) => entry.id === id && entry.Icon)) void chrome.storage.local.set({ [PANEL_TAB_KEY]: id });
  }, []);
  const navigateTo = useCallback((item: DashNavItem) => {
    const entry = PANEL_TABS.find((candidate) => candidate.nav === item);
    if (entry) selectTab(entry.id);
    else openWebsite(NAV_PATHS[item]);
  }, [selectTab]);
  useEffect(() => registerPanelRouter(navigateTo), [navigateTo]);
  const hostNavigate = useMemo(() => composerHostNavigation(navigateTo), [navigateTo]);
  // Pitch without a product opens Context in the panel, at its Your products block (the website's opener, with the panel's tab switch).
  const openContext = useMemo(() => () => openProductsBlock(() => navigateTo('context')), [navigateTo]);
  // A website dialog portals into this document: while one is open the frame spans the window (content script), and shrinks when the last closes.
  const [overlay, setOverlay] = useState(false);
  useEffect(() => watchDialogs((open) => {
    setOverlay(open);
    parentPort?.postMessage({ type: 'PANEL_OVERLAY', open });
  }), []);
  useEffect(() => {
    void chrome.storage.local.get(PANEL_TAB_KEY).then((stored: Record<string, unknown>) => {
      const restored = PANEL_TABS.find((candidate) => candidate.id === stored[PANEL_TAB_KEY]);
      if (restored) selectTab(restored.id);
    }).finally(() => setRestoredTab(true));
  }, [selectTab]);
  // The owner's billing snapshot, read per owner when a billing page (Account, Billing, Pricing) mounts and again on each revalidation (focus or visibility return, a plan change, Try again).
  const [billingRead, setBillingRead] = useState<{ owner: string; snapshot: BillingSnapshot | null; failed: boolean } | null>(null);
  const [billingRevision, setBillingRevision] = useState(0);
  const revalidateBilling = useCallback(() => setBillingRevision((revision) => revision + 1), []);
  const ownerId = owner?.id;
  // Undefined while in flight or after a failed read; a read answers only for the owner it was fetched for, so another account's snapshot never shows.
  const billing = billingRead && billingRead.owner === ownerId && !billingRead.failed ? billingRead.snapshot : undefined;
  const billingWanted = PANEL_TABS.some((entry) => BILLING_PAGES[entry.id] === true && mounted.has(entry.id));
  useEffect(() => {
    if (!ownerId || !billingWanted) return;
    let current = true;
    void fetch('/api/billing/snapshot', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('billing_unavailable');
        return (await response.json()) as BillingSnapshot | null;
      })
      .then((snapshot) => { if (current) setBillingRead({ owner: ownerId, snapshot, failed: false }); })
      .catch(() => {
        if (!current) return;
        setBillingRead({ owner: ownerId, snapshot: null, failed: true });
        notify({ type: 'error', id: 'extension-billing-load', title: "PostMine couldn't load billing. Try again.", action: { label: 'Try again', onClick: revalidateBilling } });
      });
    return () => { current = false; };
  }, [billingRevision, billingWanted, ownerId, revalidateBilling]);
  // Returning to the panel after a checkout tab re-reads billing, as the website re-reads it on focus.
  useEffect(() => {
    if (!billingWanted) return;
    const revalidate = () => { if (document.visibilityState === 'visible') revalidateBilling(); };
    window.addEventListener('focus', revalidate);
    document.addEventListener('visibilitychange', revalidate);
    return () => {
      window.removeEventListener('focus', revalidate);
      document.removeEventListener('visibilitychange', revalidate);
    };
  }, [billingWanted, revalidateBilling]);
  // A plan change refreshes the billing page inside the panel; the website keeps its page reload.
  useEffect(() => setBillingRefresh(revalidateBilling), [revalidateBilling]);
  // The website's portal link leaves the panel: it opens in a new browser tab.
  useEffect(() => {
    const leave = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.target.closest('a')?.getAttribute('href') !== PORTAL_HREF) return;
      event.preventDefault();
      openWebsite(PORTAL_HREF);
    };
    document.addEventListener('click', leave);
    return () => document.removeEventListener('click', leave);
  }, []);
  const openComposerTab = useCallback(() => selectTab('composer'), [selectTab]);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => localStorage.getItem('postmine.extension.theme') === 'light' ? 'light' : 'dark');
  useEffect(() => {
    document.documentElement.dataset.appScope = '';
    document.documentElement.dataset.appTheme = theme;
    localStorage.setItem('postmine.extension.theme', theme);
  }, [theme]);
  useEffect(() => {
    if (!registered) return;
    let disposed = false;
    let port: ExtensionPort | null = null;
    let stateMessages = 0;
    const receive = (message: unknown) => {
      if (disposed) return;
      const parsed = authStatusSchema.safeParse(message);
      if (!parsed.success) {
        if (publicReplySchema.safeParse(message).success) {
          notify({ type: 'error', title: en.login.authFailed, id: 'extension-auth-status' });
          setStatus({ state: 'signed_out', identity: null });
          setTransportOwner(undefined);
        }
        return;
      }
      const next = parsed.data;
      setTransportOwner(next.state === 'signed_in' ? next.identity?.id : undefined);
      if (next.identity && next.state === 'signed_in') {
        if (previousOwner.current && previousOwner.current !== next.identity.id) { sessionStorage.removeItem('pm.composer.session'); clearPostStudioLists(); clearWriters(); }
        previousOwner.current = next.identity.id;
        setOwner(next.identity);
      }
      setStatus(next);
    };
    const connect = () => {
      if (disposed) return;
      port = chrome.runtime.connect({ name: 'state' });
      port.onMessage.addListener((message) => { stateMessages += 1; receive(message); });
      port.onDisconnect.addListener(() => {
        if (!disposed) {
          disposed = true;
          parentPort?.postMessage({ type: 'PANEL_LOST' });
          setRegistered(false); setStatus({ state: 'signed_out', identity: null }); setTransportOwner(undefined);
        }
      });
    };
    connect();
     
    const requestStatus = (retry = false): Promise<void> => {
      const sent = stateMessages;
      return sendPanelMessage<unknown>({ type: 'AUTH_STATUS', refresh: true }).then((reply) => {
        if (sent !== stateMessages) { if (!retry) return requestStatus(true); return; }
        receive(reply);
      }).catch(() => {
        notify({ type: 'error', title: en.login.authFailed, id: 'extension-auth-status' });
        setStatus({ state: 'signed_out', identity: null });
      });
    };
    probeRef.current = requestStatus;
    void requestStatus();
    return () => { disposed = true; probeRef.current = null; port?.disconnect(); setTransportOwner(undefined); };
  }, [registered]);
  function logOut() {
    if (loggingOut || !registered) return;
    setLoggingOut(true);
    void sendPanelMessage<unknown>({ type: 'LOGOUT' }).then((result) => {
      if (!result || typeof result !== 'object' || !('revoked' in result) || typeof result.revoked !== 'boolean')
        throw new Error('logout_unavailable');
      if (!result.revoked) notify({ type: 'warning', title: 'The previous login was cleared on this device. Server revocation was not confirmed.' });
    }).catch(() => notify({ type: 'error', title: 'Log out failed. Try again.' })).finally(() => setLoggingOut(false));
  }
  const signedIn = registered && status?.state === 'signed_in';
  const setupPending = signedIn && (status?.setup == null || status.setup === 'unknown');
  const setupBlocked = signedIn && (status?.setup === 'required' || status?.setup === 'unavailable');
  const composerReady = signedIn && status?.setup === 'complete';
  // Only the panel polls setup, and only while signed in and not complete; the worker keeps no timer.
  useEffect(() => {
    if (!registered || !signedIn || composerReady) return;
    const timer = window.setInterval(() => { void probeRef.current?.(); }, 10_000);
    return () => window.clearInterval(timer);
  }, [registered, signedIn, composerReady]);
  async function retrySetup() {
    if (probing || !probeRef.current) return;
    setProbing(true);
    try { await probeRef.current(); } finally { setProbing(false); }
  }
  function finishSetup() {
    void chrome.tabs.create({ url: `${config.websiteOrigin}/en/onboarding` }).catch(() => notify({ type: 'error', title: "PostMine couldn't open the page. Try again." }));
  }
  const waiting = busy || status?.state === 'pending';
  async function logIn() {
    if (waiting || !registered) return;
    setBusy(true);
    try {
      const result: unknown = await sendPanelMessage({ type: 'LOGIN' });
      const successful = authStatusSchema.safeParse(result);
      if (!successful.success || successful.data.state !== 'signed_in') {
        notify({ type: 'error', title: en.login.authFailed });
      }
    } catch { notify({ type: 'error', title: en.login.authFailed }); }
    finally { setBusy(false); }
  }
   
  // Once shown it stays mounted: a later read, probe or click never swaps it back to a skeleton (render-time latch, no effect).
  const loaded = composerReady && Boolean(owner);
  const [composed, setComposed] = useState(false);
  if (loaded && !composed) setComposed(true);
  else if (!signedIn && composed) setComposed(false);
  // A blocked setup (required or unavailable) and sign-out still unmount it; only transient states (unknown setup, a probe) keep it mounted.
  const showComposer = signedIn && !setupBlocked && (composed || loaded);
  // The credits pill (tab row) and the composer share one provider: the balance is read per owner, on sign-in and each revalidation.
  const signedOwner = signedIn ? owner : null;
  return <AiCreditUsageProvider key={signedOwner?.id ?? ''} initialSnapshot={null} onHostNavigate={hostNavigate} refusalPresentation="banner" refreshRevision={signedOwner ? billingRevision : null}>
  <main data-app-scope data-app-theme={theme} className="extension-panel" data-overlay={overlay || undefined}>
    <PanelTabRow signedIn={signedIn} active={tab} onSelect={selectTab}
      credits={signedOwner && !isSelfHostOriginPair() ? <CreditsPill identity={signedOwner} onUpgrade={() => selectTab('pricing')} /> : null}
      account={signedIn && owner ? <AccountMenu identity={owner} theme={theme} onAccount={() => selectTab('account')} onBilling={() => selectTab('billing')} onUpgrade={() => selectTab('pricing')} onTheme={setTheme} onLogOut={logOut} /> : null} />
    {tab === 'composer' && restoredTab && !showComposer && (status === null || setupPending || composerReady) ? <ComposerStartupSkeleton /> : null}
    {status !== null && !signedIn ? <section className="extension-auth-screen">
      <div className="extension-gate"><img src="mark-512.png" alt="" /><h2>Grow on X, right here</h2>
        <p>Sign in with your X account to draft replies in your voice.</p>
        <Button variant="inverse" size="L" className="extension-login" disabled={!registered} loading={waiting} aria-label={waiting ? en.login.signingIn : undefined} onClick={() => void logIn()}>
          <IconXLogo size={16} />
          Login with X
        </Button>
      </div>
      <p className="extension-auth-legal">By continuing you agree to our <a href={`${config.websiteOrigin}/en/terms`} target="_blank" rel="noopener noreferrer">Terms</a> and <a href={`${config.websiteOrigin}/en/privacy`} target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>
    </section> : null}
    {setupBlocked && tab === 'composer' ? <section className="extension-auth-screen">
      <div className="extension-gate"><img src="mark-512.png" alt="" />
        {status?.setup === 'required' ? <>
          <h2>{en.login.finishSetupTitle}</h2>
          <p>{en.login.finishSetupBody}</p>
          <Button variant="inverse" size="L" className="extension-login" onClick={finishSetup}>{en.login.finishSetupButton}</Button>
        </> : <>
          <h2>{en.login.setupUnavailableTitle}</h2>
          <p>{en.login.setupUnavailableBody}</p>
          <Button variant="inverse" size="L" className="extension-login" loading={probing} onClick={() => void retrySetup()}>{en.login.setupRetry}</Button>
        </>}
      </div>
    </section> : null}
    {signedIn && owner ? <NativeComposer key={owner.id} identity={owner} active={tab === 'composer'} showColumn={showComposer} onOpenComposer={openComposerTab} onOpenContext={openContext} onHostNavigate={hostNavigate}>
      {PANEL_TABS.map((entry) => (entry.nav !== null || entry.Page) && mounted.has(entry.id) ? <section key={entry.id} className="extension-tab-page" hidden={tab !== entry.id}>
        <PanelDashShell identity={owner} active={entry.nav} page={entry.page} billing={billing} Loading={BILLING_PAGES[entry.id] === true && billing === undefined ? entry.Loading : undefined} onNavigate={navigateTo} onOpenPage={selectTab}>{entry.Page ? <entry.Page identity={owner} active={tab === entry.id} /> : <p className="extension-tab-placeholder">Coming next</p>}</PanelDashShell>
      </section> : null)}
      <section className="extension-tab-page extension-chat-page" hidden={tab !== 'chat'}>{mounted.has('chat') ? <ChatTab /> : null}</section>
    </NativeComposer> : null}
  </main></AiCreditUsageProvider>;
}
createRoot(document.getElementById('root')!).render(<NextIntlClientProvider locale="en" messages={en} timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone}>
  <DictationSurface.Provider value={{ capture: extensionDictation }}><Panel /><ToastHost /></DictationSurface.Provider>
</NextIntlClientProvider>);
