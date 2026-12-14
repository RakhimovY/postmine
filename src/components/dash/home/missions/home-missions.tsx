'use client';

import { isSelfHostOriginPair } from '@/lib/csp';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown } from 'lucide-react';
import { AnimatePresence, animate, motion, MotionConfig, motionValue, useReducedMotion, type MotionValue } from 'motion/react';
import type { MissionId } from '@/lib/ai-credits/contracts';
import { MISSION_IDS, type MissionsReadModel } from '@/lib/onboarding/missions-wire';
import { dismissToast, notify } from '@/lib/toast';
import { extensionInstallUrl } from '@/lib/extension-availability';
import { Skeleton } from '@/components/ui/skeleton';
import { TruncatedText } from '@/components/ui/truncated-text';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useOptionalDashNavigation } from '../../dash-app-shell';
import { useComposerSurface } from '../../composer/composer-surface';
import { missionsStore, useMissions, type MissionsStore } from './missions-store';
import { useExtensionInstallCheck } from './use-extension-install';
import { MissionGlyph } from './mission-icons';
import { Award05Icon } from '@/components/ui/award-05-icon';
import sectionTitle from '../section-title.module.css';
import styles from './missions.module.css';

type Mission = MissionsReadModel['missions'][number];

const READ_FAILED_TOAST = 'home-missions-read';
const ABOUT_FIELD = 'textarea[data-about-field]:not([readonly]):not(:disabled)';
/** Context renders the About You field after its own read; wait for the editable field, bounded. */
const ABOUT_FIELD_WAIT_MS = 10_000;
/** Every row animates its height, margins and corner radii with this one damped spring: stiffness 320, damping 20.5
    (about 11% overshoot, first peak near 230 ms, the reference accordion's measured shape). */
const ROW_SPRING = { type: 'spring', stiffness: 320, damping: 20.5, mass: 1 } as const;
/** The open panel stays mounted this long on close, so the spring settles on visible content before it unmounts. */
const CLOSE_HOLD_S = 0.6;
/** Mirrors `--missions-row-h` in missions.module.css: a closed row is this tall (the trigger's min-height). */
const CLOSED_ROW_HEIGHT = 44;
/** The open row's margin toward each neighbour it has (CSS has no mirror: the row controller writes it). */
const OPEN_ROW_GAP = 10;
/** Mirrors `--missions-panel-h`: the open row's panel height (its height is the spring's target, not a CSS auto). */
const PANEL_HEIGHT = 30;
const CORNER = '16px';
/** Set on the list when the open row's row springs have completed: its value is the open row's index. Removed when a new target starts. */
const SETTLED_ATTR = 'data-missions-settled';
/** Context mounts after the tab switch: `act` runs now and on each DOM change until it succeeds, bounded by ABOUT_FIELD_WAIT_MS. */
function whenContextReady(act: () => boolean) {
  if (act()) return;
  const observer = new MutationObserver(() => { if (act()) stop(); });
  const timer = setTimeout(() => stop(), ABOUT_FIELD_WAIT_MS);
  function stop() { observer.disconnect(); clearTimeout(timer); }
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['readonly', 'disabled', 'hidden', 'inert'] });
}

function focusAboutField() {
  whenContextReady(() => {
    const field = document.querySelector<HTMLTextAreaElement>(ABOUT_FIELD);
    if (!field || field.closest('[hidden], [inert]')) return false;
    field.focus({ preventScroll: true });
    if (document.activeElement !== field) return false;
    field.scrollIntoView?.({ block: 'center' });
    return true;
  });
}

 
function revealProducts() {
  whenContextReady(() => {
    const card = document.getElementById('products');
    if (!card) return false;
    card.scrollIntoView({ block: 'start' });
    return true;
  });
}

/** One skeleton row with the loaded row's trigger geometry: the glyph and label bars at the closed row's height. */
function SkeletonTrigger() {
  return <div className={styles.trigger} data-home-skeleton-row>
    <Skeleton width={18} height={18} radius={4} />
    <Skeleton width="45%" height={14} />
  </div>;
}

/** The checklist while its first read is in flight (UXR-16): the card's title and icon in place, then the all-pending layout the
    loaded list shows: the first row open with its sub-line and one 10px gap below, the other rows in one card. */
export function HomeFirstStepsSkeleton() {
  const t = useTranslations('dashboard.home.missions');
  return <div className={styles.section} data-home-missions-skeleton aria-busy="true">
    <div className={styles.card}>
      <div className={styles.header}>
        <h2 className={cn(sectionTitle.title, sectionTitle.titleRow)}>
          <TruncatedText as="span" text={t('title')} className={sectionTitle.titleText}>{t('title')}</TruncatedText>
          <Award05Icon className={cn(sectionTitle.titleIcon, styles.titleIcon)} />
        </h2>
      </div>
      <div className={styles.list}>
        <div className={cn(styles.row, styles.skeletonGroup, styles.skeletonOpen)} data-home-skeleton-group>
          <SkeletonTrigger />
          <div className={styles.panel}><div className={styles.detail}><Skeleton width="60%" height={12} /></div></div>
        </div>
        <div className={cn(styles.row, styles.skeletonGroup)} data-home-skeleton-group>
          {MISSION_IDS.slice(1).map((id) => <SkeletonTrigger key={id} />)}
        </div>
      </div>
    </div>
  </div>;
}

/** Registers the verified dashboard user as the missions owner; Home and the sidebar read the same store. */
export function HomeMissionsScope({ authUserId, store = missionsStore }: { authUserId: string; store?: MissionsStore }) {
  useEffect(() => store.setOwner(authUserId), [store, authUserId]);
  return null;
}



export function HomeMissions({ store = missionsStore }: { store?: MissionsStore }) {
  const t = useTranslations('dashboard.home.missions');
  const navigation = useOptionalDashNavigation();
  const composer = useComposerSurface();
  const { owner, read } = useMissions(store);
  useExtensionInstallCheck(store, read);
  const [chosen, setChosen] = useState<MissionId | undefined>(undefined);
  /** The row that was open at the first read: a mission that completes while open stays open (no auto-jump). */
  const [anchor, setAnchor] = useState<MissionId | null>(null);
  /** True once this mount's own refresh (its flight, or the shared one it joined) published its response. Snapshots on screen
      before that, including a retained one from an earlier visit or a hydrated server snapshot, never anchor. */
  const [visitLanded, setVisitLanded] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const visible = owner !== null;
  const failedEpisode = read.status === 'error' ? read.episode : null;

  // Every missions read this visit starts goes through this helper (the mount read, the read-failed Retry): the first result the
  // store accepts for the visit sets `visitLanded`, and the anchor is taken only from that. A concurrent read is shared, never duplicated.
  const readForVisit = useCallback(() => {
    void store.refresh().then((accepted) => { if (accepted) setVisitLanded(true); });
  }, [store]);
  useEffect(() => {
    if (owner === null) return;
    readForVisit();
  }, [owner, readForVisit]);
  useEffect(() => {
    if (!visible || failedEpisode === null) return;
    notify({ type: 'error', id: READ_FAILED_TOAST, title: t('readFailed'), duration: Infinity,
      action: { label: t('retry'), onClick: readForVisit } });
    return () => dismissToast(READ_FAILED_TOAST);
  }, [visible, failedEpisode, readForVisit, t]);

  if (read.status === 'error') return null;
  const missions = read.status === 'ready' ? read.model.missions : null;
  if (missions?.length === 0) return null;
  if (missions === null) return <HomeFirstStepsSkeleton />;

  // Exactly one row is open: the chosen one, else the anchor, else the first pending mission, else the first mission.
  const defaultId = missions.find((mission) => mission.state === 'pending')?.id ?? missions[0]?.id ?? null;
  if (anchor === null && defaultId !== null && visitLanded && read.status === 'ready' && !read.cached) setAnchor(defaultId);
  const openIndex = Math.max(0, missions.findIndex((mission) => mission.id === (chosen ?? anchor ?? defaultId)));

  const openMission = (id: MissionId) => {
    if (id === 'confirm_about_me') { navigation?.selectNavItem('context'); focusAboutField(); }
    else if (id === 'create_writer') navigation?.selectNavItem('postStudio');
    else if (id === 'add_product') { navigation?.selectNavItem('context'); revealProducts(); }
    else if (id === 'prepare_first_reply') navigation?.selectNavItem('feeds');
    else if (id === 'install_extension') { /* The row's native store link opens the store in a new tab; no other effect. */ }
    else void composer?.openComposer();
  };

  return <div className={styles.section} data-home-missions-section>
    <MotionConfig reducedMotion="user">
      <div className={styles.card} data-home-missions>
        <div className={styles.header} data-home-missions-header>
          <h2 className={cn(sectionTitle.title, sectionTitle.titleRow)} data-home-missions-title>
            <TruncatedText as="span" text={t('title')} className={sectionTitle.titleText}>{t('title')}</TruncatedText>
            <Award05Icon className={cn(sectionTitle.titleIcon, styles.titleIcon)} />
          </h2>
        </div>
        <div ref={trackRef} className={styles.list} data-home-missions-track>
          <MissionRows rows={missions} openIndex={openIndex} trackRef={trackRef} onOpen={(id) => setChosen(id)} onAction={openMission} />
        </div>
      </div>
    </MotionConfig>
  </div>;
}

/** The rows and their accordion. One controller owns every row's height and margins: each row has a weight (1 = open) that
    springs to its target with ROW_SPRING, and each frame the weights are normalised to sum to 1 and written as pixels. A row's
    height is CLOSED + share x PANEL, its margins are share x 10 toward each neighbour it has. The list has no pinned height: it
    is the sum of its rows, so it is N x 44 + 30 + 2 x 10 with an interior row open and N x 44 + 30 + 10 with the first or last
    row open, and it changes only through the same spring; an interrupted click starts from the current values. */
function MissionRows({ rows, openIndex, trackRef, onOpen, onAction }: {
  rows: readonly Mission[];
  openIndex: number;
  trackRef: RefObject<HTMLDivElement | null>;
  onOpen(id: MissionId): void;
  onAction(id: MissionId): void;
}) {
  const reduce = useReducedMotion() ?? false;
  const accordion = useMissionAccordion(rows.length, openIndex, reduce, trackRef);
  return <>{rows.map((mission, index) => {
    const open = index === openIndex;
    return <MissionRow key={mission.id} mission={mission} open={open}
      roundTop={open || index === 0 || index - 1 === openIndex}
      roundBottom={open || index === rows.length - 1 || index + 1 === openIndex}
      rowRef={accordion.rowRef(index)}
      onOpen={() => onOpen(mission.id)}
      onAction={() => onAction(mission.id)} />;
  })}</>;
}

function useMissionAccordion(count: number, openIndex: number, reduce: boolean, trackRef: RefObject<HTMLDivElement | null>) {
  const weights = useMemo(() => Array.from({ length: count }, () => motionValue(0)), [count]);
  const nodes = useRef<(HTMLDivElement | null)[]>([]);
  const openRef = useRef(openIndex);
  const primedFor = useRef<MotionValue<number>[] | null>(null);
  const settleRun = useRef(0);
  useLayoutEffect(() => { openRef.current = openIndex; }, [openIndex]);
  const apply = useCallback(() => {
    const raw = weights.map((weight) => weight.get());
    const total = raw.reduce((sum, value) => sum + value, 0);
    const shares = total > 1e-6 ? raw.map((value) => value / total) : raw.map((_, index) => (index === openRef.current ? 1 : 0));
    const last = weights.length - 1;
    nodes.current.forEach((node, index) => {
      if (!node || index > last) return;
      const share = shares[index] ?? 0;
      node.style.height = `${CLOSED_ROW_HEIGHT + share * PANEL_HEIGHT}px`;
      node.style.marginTop = `${index === 0 ? 0 : share * OPEN_ROW_GAP}px`;
      node.style.marginBottom = `${index === last ? 0 : share * OPEN_ROW_GAP}px`;
    });
  }, [weights]);
  useLayoutEffect(() => {
    const stops = weights.map((weight) => weight.on('change', apply));
    apply();
    return () => stops.forEach((stop) => stop());
  }, [weights, apply]);
  // A new target clears the settled mark before paint: the mark names the open row whose spring has completed.
  useLayoutEffect(() => { trackRef.current?.removeAttribute(SETTLED_ATTR); }, [openIndex, trackRef]);
  useEffect(() => {
    const first = primedFor.current !== weights;
    primedFor.current = weights;
    const run = ++settleRun.current;
    const settle = () => { if (run === settleRun.current) trackRef.current?.setAttribute(SETTLED_ATTR, String(openIndex)); };
    if (first || reduce) {
      weights.forEach((weight, index) => weight.set(index === openIndex ? 1 : 0));
      apply();
      settle();
      return;
    }
    const springs = weights.map((weight, index) => animate(weight, index === openIndex ? 1 : 0, ROW_SPRING));
    apply();
    void Promise.all(springs).then(settle, () => {});
  }, [weights, openIndex, reduce, apply, trackRef]);
  const rowRef = (index: number) => (node: HTMLDivElement | null) => { nodes.current[index] = node; };
  return { rowRef };
}
function MissionRow({ mission, open, roundTop, roundBottom, rowRef, onOpen, onAction }: {
  mission: Mission;
  open: boolean;
  /** A row rounds its top (bottom) corners when it is first (last), touches the open row, or is open itself. */
  roundTop: boolean;
  roundBottom: boolean;
  /** The accordion controller's ref: it writes this row's height and margins each frame. */
  rowRef: (node: HTMLDivElement | null) => void;
  /** The open row cannot be collapsed: its header is focusable but does nothing; a closed row opens. */
  onOpen(): void;
  onAction(): void;
}) {
  const t = useTranslations('dashboard.home.missions');
  const reduce = useReducedMotion();
  const triggerId = useId();
  const panelId = useId();
  const done = mission.state === 'completed';
   
  const installUrl = mission.id === 'install_extension' ? extensionInstallUrl() : undefined;
  const noCta = installUrl === null;
  // A live flip (pending -> completed while on screen) animates once; the first render and a reload never do.
  const [known, setKnown] = useState({ state: mission.state, live: false });
  if (known.state !== mission.state) setKnown({ state: mission.state, live: known.state === 'pending' && mission.state === 'completed' });
  const detailLine = <TruncatedText as="span" text={t(`items.${mission.id}.description`)} clickable className={styles.description} data-mission-subtitle>{t(`items.${mission.id}.description`)}</TruncatedText>;
  return <motion.div ref={rowRef} data-mission-row={mission.id} data-open={open || undefined} data-live-flip={known.live || undefined}
    className={cn(styles.row, open && styles.rowOpen)}
    initial={false}
    animate={{
      '--corner-top': roundTop ? CORNER : '0px',
      '--corner-bottom': roundBottom ? CORNER : '0px',
    }}
    transition={reduce ? { duration: 0 } : ROW_SPRING}>
    <Button type="button" variant="row" id={triggerId} className={styles.trigger} aria-expanded={open} aria-controls={panelId}
      data-mission-tile={mission.id} data-state={mission.state} onClick={open ? undefined : onOpen}>
      <span className={styles.glyph} data-mission-icon aria-hidden="true"><MissionGlyph id={mission.id} /></span>
      <TruncatedText as="span" text={t(`items.${mission.id}.title`)} clickable className={styles.label} data-mission-title>{t(`items.${mission.id}.title`)}</TruncatedText>
      <span className={styles.rewardSlot}>
        {isSelfHostOriginPair() || mission.rewardAiCredits <= 0 ? null : <>
          <span className={cn(styles.reward, done && styles.rewardDone)} data-mission-reward aria-hidden={open || undefined}>{t('rewardShort', { credits: mission.rewardAiCredits })}</span>
          <span className={cn(styles.rewardFull, done && styles.rewardDone)} data-mission-reward-line aria-hidden={!open || undefined}>{t('reward', { credits: mission.rewardAiCredits })}</span>
        </>}
      </span>
      {done ? <span className="sr-only">{t('completed')}</span> : null}
      <ChevronDown size={16} aria-hidden="true" className={styles.chevron} />
    </Button>
    <AnimatePresence initial={false}>
      {open ? <motion.div key="panel" id={panelId} role="region" aria-labelledby={triggerId} className={styles.panel} data-mission-panel
        exit={{ opacity: [1, 1], transition: { duration: reduce ? 0 : CLOSE_HOLD_S, ease: 'linear' } }}>
        <motion.div initial={reduce ? false : { opacity: 0, filter: 'blur(2px)' }} animate={{ opacity: 1, filter: 'blur(0px)' }}
          transition={reduce ? { duration: 0 } : { duration: 0.3, delay: 0.3, ease: 'easeOut' }}>
          {done || noCta ? <div className={styles.detail}>{detailLine}</div>
            : installUrl ? <Button asChild variant="row" className={cn(styles.detail, styles.action)} data-mission-cta
              aria-label={`${t(`items.${mission.id}.title`)}: ${t(`items.${mission.id}.cta`)}`} onClick={onAction}>
              <a href={installUrl} target="_blank" rel="noopener noreferrer">{detailLine}<span className={styles.installCta}>{t(`items.${mission.id}.cta`)}</span></a>
            </Button>
            : <Button type="button" variant="row" className={cn(styles.detail, styles.action)} data-mission-cta
              aria-label={`${t(`items.${mission.id}.title`)}: ${t(`items.${mission.id}.cta`)}`} onClick={onAction}>{detailLine}</Button>}
        </motion.div>
      </motion.div> : null}
    </AnimatePresence>
  </motion.div>;
}
