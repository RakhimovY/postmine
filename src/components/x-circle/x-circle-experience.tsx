'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { z } from 'zod';
import { IconCopy, IconDownload, IconX } from '@/components/app/icons';
import { Closing } from '@/components/landing/closing';
import { LandingCta } from '@/components/landing/landing-cta';
import ctaStyles from '@/components/landing/cta.module.css';
import { RoastHero } from '@/components/twitter-roast/roast-shared';
import { RoastMascot } from '@/components/twitter-roast/roast-mascot';
import { XProfileCard, type XCardProfile } from '@/components/twitter-roast/x-profile-card';
import roastSharedStyles from '@/components/twitter-roast/roast-shared.module.css';
import { track } from '@/lib/analytics';
import { BASE } from '@/lib/seo-alternates';
import { buildCircle } from '@/lib/x-circle/build-circle';
import { layoutCircle } from '@/lib/x-circle/layout';
import { circlePostText, postIntentUrl } from '@/lib/x-circle/post-text';
import { CIRCLE_PNG_SIZE, renderCirclePng, type CircleBird } from '@/lib/x-circle/render-png';
import type { SavedCircle } from '@/lib/x-circle/server/shares';
import { X_CIRCLE_LOGIN_PATH } from '@/lib/x-circle/sign-in';
import { CircleError, type CircleErrorCode, type Member, type Person } from '@/lib/x-circle/types';
import { joinedLabelOf } from '@/lib/twitter-roast/api-client';
import { copyShareResult, saveImageBlob, supportsImageClipboard } from '@/lib/twitter-roast/share-result';
import type { RoastProfile } from '@/lib/twitter-roast/types';
import { dismissToast, notify } from '@/lib/toast';
import { LiveCircle } from './live-circle';
import { Button } from '@/components/ui/button';
import styles from './x-circle.module.css';

const FAILURE_TOAST_ID = 'x-circle-failure';
const SHARE_TOAST_ID = 'x-circle-share';
/** The visitor's own finished circle, kept for a return to the same address in this tab. */
const KEPT_KEY = 'x-circle';
/** Late avatars arriving together cause one redraw of the final picture. */
const LATE_REPAINT_MS = 300;

/** Typed `buildCircle` failure -> its toast copy; `aborted` is a superseded run and stays silent. */
const ERROR_COPY_KEY: Record<Exclude<CircleErrorCode, 'aborted'>, 'notFound' | 'private' | 'suspended' | 'empty' | 'rateLimited' | 'unavailable'> = {
  bad_handle: 'notFound',
  not_found: 'notFound',
  private: 'private',
  suspended: 'suspended',
  empty: 'empty',
  no_one: 'empty',
  rate_limited: 'rateLimited',
  unavailable: 'unavailable',
};

/** Decorative ring placeholder until the first page is scored: a centre disc and two rings, in % of the square. */
const RING_DOTS = [
  { x: 50, y: 50, d: 20 },
  ...Array.from({ length: 8 }, (_, i) => ({ x: 50 + 25 * Math.cos((i * Math.PI) / 4), y: 50 + 25 * Math.sin((i * Math.PI) / 4), d: 10 })),
  ...Array.from({ length: 14 }, (_, i) => ({ x: 50 + 39 * Math.cos((i * Math.PI) / 7 + 0.2), y: 50 + 39 * Math.sin((i * Math.PI) / 7 + 0.2), d: 7 })),
];

/** What a picture shows: the owner and the ranked members. */
type Drawn = { owner: Person; members: Member[] };
/** The on-page canvas copy of a circle (pixel-density sharp), shown over the live view. */
type Picture = { drawn: Drawn; url: string };

type Run =
  | { phase: 'idle' }
  | { phase: 'running'; handle: string; owner: Person | null; live: Drawn | null; postsComplete: boolean }
  // `link`: the `?c=` id of this circle; undefined while it is being saved, null if saving failed.
  | { phase: 'done'; drawn: Drawn; picture: Picture | null; savedId: string | null; link: string | null | undefined }
  // A read that stopped after content appeared: that content stays, with an inline Retry.
  | { phase: 'failed'; handle: string; owner: Person | null; live: Drawn | null; actionable: Drawn | null; message: string };

/** The owner as the Jev profile card reads it; what the source did not send stays absent. */
function ownerProfile(owner: Person): XCardProfile {
  return {
    name: owner.name,
    handle: owner.handle,
    verified: owner.verified === true,
    bio: owner.bio ?? '',
    bioUrlEntities: null,
    bioLink: null,
    profileUrl: `https://x.com/${owner.handle}`,
    metaLines: [owner.location, joinedLabelOf(owner.joined ?? null)].filter((line): line is string => Boolean(line)),
    following: owner.following,
    followers: owner.followers,
    postsCount: '',
    avatarUrl: owner.avatar,
    coverUrl: owner.banner ?? null,
  };
}

/** A saved circle as the drawing code reads it: ranked people, no scores (none were saved). */
function savedDrawn(saved: { owner: Person; members: Person[] }): Drawn {
  return {
    owner: saved.owner,
    members: saved.members.map(({ handle, name, avatar }) => ({
      handle, name, avatar, score: 0, counts: { reply: 0, quote: 0, mention: 0, repost: 0 }, fromYou: 0, fromThem: 0,
    })),
  };
}

// The share endpoint accepts plain display text of at most 50 characters.
const plainName = (value: string) => value.replace(/[<>\p{Cc}]/gu, '').slice(0, 50);



/** A stored circle as a restored page renders it; an entry of any other shape (an older release's, say) is none. */
const keptPerson = z.object({ handle: z.string(), name: z.string(), avatar: z.string() });
const keptCircle = z.object({
  search: z.string(),
  drawn: z.object({
    owner: keptPerson.extend({
      bio: z.string().optional(), banner: z.string().optional(), location: z.string().optional(), joined: z.string().optional(),
      followers: z.number().optional(), following: z.number().optional(), verified: z.boolean().optional(),
    }),
    members: z.array(keptPerson).min(1),
  }),
  link: z.string().nullish(),
});

/** The circle kept for this address; a broken or unavailable storage reads as none. */
function readKept(): { drawn: Drawn; link?: string | null } | null {
  try {
    const kept = keptCircle.safeParse(JSON.parse(window.sessionStorage.getItem(KEPT_KEY) ?? 'null'));
    if (!kept.success || kept.data.search !== window.location.search) return null;
    return { drawn: savedDrawn(kept.data.drawn), link: kept.data.link };
  } catch {
    return null;
  }
}

export function XCircleExperience({
  idleProfile,
  saved = null,
  faq,
}: {
  idleProfile: RoastProfile;
  saved?: SavedCircle | null;
  /** The short FAQ, under the CTA. */
  faq: ReactNode;
}) {
  const t = useTranslations('xCircle');
  const locale = useLocale();
  const [initialSaved] = useState(() => (saved ? savedDrawn(saved) : null));
  const [run, setRun] = useState<Run>(() => (saved && initialSaved ? { phase: 'done', drawn: initialSaved, picture: null, savedId: saved.id, link: saved.id } : { phase: 'idle' }));
  const [sharing, setSharing] = useState<'copy' | 'download' | 'post' | null>(null);
  // The visible "Open X to post" link in the share panel: the intent URL of a Post on X whose tab
  // the browser blocked, or 'ready' after Download / Copy (that URL is built at render).
  const [postLink, setPostLink] = useState<{ blocked: string } | 'ready' | null>(null);
  const currentRef = useRef<AbortController | null>(null);
  // Blob URLs of on-page pictures; released when replaced by a newer circle or on unmount
  // (not in a render effect, whose StrictMode replay would revoke the URL the <img> still shows).
  const imageUrlsRef = useRef<string[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const squareRef = useRef<HTMLDivElement | null>(null);
  // Pending redraw of the final picture for late avatars (see repaintWhenLate).
  const lateTimerRef = useRef<number | null>(null);
  // Paints are numbered in start order; the newest painted picture of a build is the one shown.
  const paintSeqRef = useRef(0);
  const newestPictureRef = useRef<{ runId: number; version: number; picture: Picture } | null>(null);
  // Incremented by every submit: work of a superseded circle (pictures, share feedback, the
  // saved link) is dropped, so a previous circle's result never lands under the next one.
  const runIdRef = useRef(0);
  // One exported 1200x1200 PNG per ranking object shown, made on first need.
  const exportsRef = useRef(new WeakMap<Drawn, Promise<Blob>>());
  // One `?c=` save per build (keyed by run id), made only from the final picture.
  const savesRef = useRef(new Map<string, Promise<string | null>>());
  const sharer = saved?.owner.handle ?? null;
  const ownBird: CircleBird = saved ? 'hug' : 'wave';

  const releaseImages = (keep: string | null) => {
    for (const url of imageUrlsRef.current) if (url !== keep) URL.revokeObjectURL(url);
    imageUrlsRef.current = keep ? [keep] : [];
  };

  useEffect(() => () => {
    currentRef.current?.abort();
    if (lateTimerRef.current !== null) window.clearTimeout(lateTimerRef.current);
    releaseImages(null);
  }, []);

  const birdFor = (drawn: Drawn): CircleBird => (drawn === initialSaved && saved ? saved.bird : ownBird);

  /**
   * The exported PNG of exactly this ranking (drawn once, then reused by every action). An
   * avatar that arrives after it was drawn drops it, so the next action draws it with the photo.
   */
  const exportPng = (drawn: Drawn, { onLateImage, imagesBy }: { onLateImage?: () => void; imagesBy?: number } = {}): Promise<Blob> => {
    let blob = exportsRef.current.get(drawn);
    if (!blob) {
      const drawing = renderCirclePng(drawn.owner, drawn.members, {
        bird: birdFor(drawn),
        imagesBy,
        onLateImage: () => {
          if (exportsRef.current.get(drawn) === drawing) exportsRef.current.delete(drawn);
          onLateImage?.();
        },
      });
      drawing.catch(() => exportsRef.current.delete(drawn));
      exportsRef.current.set(drawn, drawing);
      blob = drawing;
    }
    return blob;
  };

  /**
   * A final picture drawn with an initial for an avatar that took longer than IMAGE_WAIT_MS is
   * redrawn (debounced, this build only) once the photo arrives: the on-page picture and the
   * export for Copy / Download. The share link is not saved again; its row already carries the
   * avatar links, and Post on X stays enabled throughout.
   */
  const repaintWhenLate = (drawn: Drawn, runId: number) => () => {
    exportsRef.current.delete(drawn);
    if (lateTimerRef.current !== null) window.clearTimeout(lateTimerRef.current);
    lateTimerRef.current = window.setTimeout(() => {
      lateTimerRef.current = null;
      void paint(drawn, runId).then((picture) => {
        if (!picture) return;
        releaseImages(picture.url);
        setRun((current) => (current.phase === 'done' && current.drawn === drawn ? { ...current, picture } : current));
      }).catch(() => {});
    }, LATE_REPAINT_MS);
  };

  

  const paint = async (drawn: Drawn, runId: number, imagesBy?: number): Promise<Picture | null> => {
    paintSeqRef.current += 1;
    const version = paintSeqRef.current;
    const density = Math.max(1, window.devicePixelRatio || 1);
    const side = squareRef.current?.getBoundingClientRect().width ?? 0;
    const pixelRatio = Math.min(3, side > 0 ? (side * density) / CIRCLE_PNG_SIZE : density);
    const onLateImage = repaintWhenLate(drawn, runId);
    const blob = pixelRatio === 1 ? await exportPng(drawn, { onLateImage, imagesBy }) : await renderCirclePng(drawn.owner, drawn.members, { bird: birdFor(drawn), pixelRatio, onLateImage, imagesBy });
    if (runIdRef.current !== runId) return null;
    // F8: a later-started paint (a late-avatar redraw) that already landed wins over this one,
    // whichever phase the run is in; the caller then shows that newer picture.
    const newest = newestPictureRef.current;
    if (newest && newest.runId === runId && newest.version > version) return newest.picture;
    const url = URL.createObjectURL(blob);
    imageUrlsRef.current.push(url);
    const picture = { drawn, url };
    newestPictureRef.current = { runId, version, picture };
    return picture;
  };

  // A circle that is there on load: the visitor's own one kept for this address, else a shared
  // link's (on screen from the server render). Its actions work at once; the crisp canvas copy
  // replaces the live view when drawn (no provider call).
  useEffect(() => {
    const kept = readKept();
    const shown = kept?.drawn ?? initialSaved;
    if (!shown) return;
    if (kept) {
      setRun({ phase: 'done', drawn: kept.drawn, picture: null, savedId: null, link: kept.link ?? undefined });
      // Left before its link arrived: save it now.
      if (!kept.link) void saveLink(kept.drawn);
    }
    void paint(shown, runIdRef.current).then((picture) => {
      if (picture) setRun((current) => (current.phase === 'done' && current.drawn === shown ? { ...current, picture } : current));
    }).catch(() => {});
    // Mount-only: both sources are fixed for this page view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keeps the own finished circle (no saved id), and its link once that arrives.
  useEffect(() => {
    if (run.phase !== 'done' || run.savedId !== null) return;
    try {
      window.sessionStorage.setItem(KEPT_KEY, JSON.stringify({ search: window.location.search, drawn: run.drawn, link: run.link }));
    } catch {
      // No storage: a return shows the empty page.
    }
  }, [run]);

  // The busy panel disables the pressed button, which drops keyboard focus: give it back.
  const pressedRef = useRef<Element | null>(null);
  useEffect(() => {
    if (sharing !== null) return;
    const pressed = pressedRef.current;
    pressedRef.current = null;
    if (pressed instanceof HTMLElement && document.activeElement === document.body) pressed.focus({ preventScroll: true });
  }, [sharing]);

  /** Saves the final circle of this build for its `?c=` link (once; a failed save is retried on the next Post). */
  const saveLink = (drawn: Drawn): Promise<string | null> => {
    const people = drawn.members.slice(0, layoutCircle(drawn.members).nodes.length);
    const key = String(runIdRef.current);
    const cached = savesRef.current.get(key);
    if (cached) return cached;
    const saving = fetch('/api/x-circles/share', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        owner: { handle: drawn.owner.handle, name: plainName(drawn.owner.name), avatar: drawn.owner.avatar },
        members: people.map((member, index) => ({ handle: member.handle, name: plainName(member.name), avatar: member.avatar, rank: index + 1 })),
        bird: birdFor(drawn),
      }),
    })
      .then(async (response) => {
        const body: unknown = response.ok ? await response.json() : null;
        return body && typeof body === 'object' && 'id' in body && typeof body.id === 'string' ? body.id : null;
      })
      .catch(() => null);
    savesRef.current.set(key, saving);
    void saving.then((id) => {
      if (id === null) savesRef.current.delete(key);
      setRun((current) => (current.phase === 'done' && current.drawn === drawn ? { ...current, link: id } : current));
    });
    return saving;
  };

  const start = async (handle: string | null, raw: string) => {
    dismissToast(FAILURE_TOAST_ID);
    runIdRef.current += 1;
    const runId = runIdRef.current;
    if (lateTimerRef.current !== null) window.clearTimeout(lateTimerRef.current);
    lateTimerRef.current = null;
    setSharing(null);
    currentRef.current?.abort();
    currentRef.current = null;
    releaseImages(null);
    setPostLink(null);
    if (handle === null) {
      setRun({ phase: 'idle' });
      notify({ type: 'error', id: FAILURE_TOAST_ID, title: t('errors.notFound', { handle: raw.replace(/^@+/, '') }) });
      return;
    }
    const controller = new AbortController();
    currentRef.current = controller;
    const update = (change: (current: Extract<Run, { phase: 'running' }>) => Run) => {
      if (currentRef.current !== controller) return;
      setRun((current) => (current.phase === 'running' && current.handle === handle ? change(current) : current));
    };
    setRun({ phase: 'running', handle, owner: null, live: null, postsComplete: false });
    track('circle_started', { feature: 'x_circle' });
    const startedAt = performance.now();
    const finished = (error_code?: CircleErrorCode) => track('circle_finished', {
      feature: 'x_circle',
      result: error_code ? 'fail' : 'ok',
      error_code,
      duration_ms: Math.round(performance.now() - startedAt),
    });
    try {
      const circle = await buildCircle(handle, {
        signal: controller.signal,
        onProfile: (owner) => update((current) => ({ ...current, owner })),
        onSnapshot: (live, { postsComplete }) => {
          const drawn = { owner: live.owner, members: live.members };
          // Once every own post is in the actions work on this ranking; its PNG is drawn only
          // when an action asks for it, so passing rankings never render (or wait on) a picture.
          update((current) => ({ ...current, live: drawn, postsComplete }));
        },
      });
      const drawn = { owner: circle.owner, members: circle.members };
      const picture = await paint(drawn, runId, circle.imagesBy);
      if (currentRef.current !== controller || !picture) return;
      currentRef.current = null;
      releaseImages(picture.url);
      setRun({ phase: 'done', drawn, picture, savedId: null, link: undefined });
      finished();
      // The one save of this build, from its final picture; Post on X waits for it.
      void saveLink(drawn);
    } catch (error) {
      if (currentRef.current !== controller) return;
      currentRef.current = null;
      const code = error instanceof CircleError ? error.code : 'unavailable';
      if (code === 'aborted') return;
      finished(code);
      const message = t(`errors.${ERROR_COPY_KEY[code]}`, { handle });
      // Content already on screen stays: the profile and the partial circle, with a Retry.
      setRun((current) => (current.phase === 'running' && (current.owner || current.live)
        ? { phase: 'failed', handle, owner: current.owner, live: current.live, actionable: current.postsComplete ? current.live : null, message }
        : { phase: 'idle' }));
      notify({ type: 'error', id: FAILURE_TOAST_ID, title: message });
    }
  };

  const running = run.phase === 'running' ? run : null;
  const done = run.phase === 'done' ? run : null;
  const failed = run.phase === 'failed' ? run : null;
  const owner = running?.owner ?? failed?.owner ?? done?.drawn.owner ?? null;
  const drawn = running?.live ?? failed?.live ?? done?.drawn ?? null;
  // What the share row acts on: the finished circle, or the live one once every own post is in.
  // A failure after the row was usable keeps it usable on that last good ranking.
  const actionable = done?.drawn ?? (running?.postsComplete ? running.live : null) ?? failed?.actionable ?? null;
  const viewingSaved = done !== null && done.savedId !== null;
  const remark = running
    ? t(running.postsComplete ? 'remarks.adding' : 'remarks.reading')
    : failed
      ? t('remarks.stopped')
      : viewingSaved
        ? t('remarks.saved', { handle: done.drawn.owner.handle })
        : done
          ? t('remarks.done')
          : t('remarks.idle');

  /** The X Circle link a post carries, with this circle's `?c=` id when it has one. */
  const shareLink = (id: string | null | undefined, content?: 'download') => {
    const url = new URL(`${BASE}/${locale}/x-circle`);
    if (id) url.searchParams.set('c', id);
    url.searchParams.set('utm_source', 'x');
    url.searchParams.set('utm_medium', 'social');
    url.searchParams.set('utm_campaign', 'x_circle_share');
    if (content) url.searchParams.set('utm_content', content);
    return url.href;
  };

  const trackShared = (action: 'copy' | 'download' | 'post') => track('circle_shared', { feature: 'x_circle', action });

  /** Puts the PNG on the clipboard and reports the outcome, unless a new submit superseded it. */
  const copyImage = async (blob: Promise<Blob>, runId: number) => {
    try {
      const outcome = await copyShareResult(() => blob);
      if (outcome === 'image') trackShared('copy');
      if (runIdRef.current !== runId) return;
      if (outcome === 'image') setPostLink('ready');
      notify(outcome === 'image'
        ? { type: 'success', id: SHARE_TOAST_ID, title: t('actions.copied') }
        : { type: 'info', id: SHARE_TOAST_ID, title: t('actions.copyUnsupported'), description: t('actions.copyUnsupportedBody') });
    } catch {
      if (runIdRef.current !== runId) return;
      notify({ type: 'error', id: SHARE_TOAST_ID, title: t('actions.copyFailed'), description: t('actions.copyFailedBody') });
    }
  };

  /**
   * The intent cannot carry an image, so Post on X is image-first: without image clipboard
   * support it points at Save and opens nothing. Otherwise the clipboard write starts
   * and a blank tab is reserved inside the click gesture (a tab opened after an await can be
   * popup-blocked); the tab goes to the prefilled post only after the PNG is on the clipboard,
   * and is closed when the copy fails. The post links to this circle's saved `?c=` page; when
   * that link cannot be created (after one retry) the post still goes out with the image and
   * the plain X Circle link, and the toast says the share link could not be created. When the
   * browser blocked the reserved tab, nothing is opened after the await: a visible "Open X to
   * post" link is offered. A result after a new submit is dropped (its reserved tab closed).
   */
  const postOnX = async (shown: Drawn, blob: Promise<Blob>, linkId: () => Promise<string | null>, runId: number) => {
    setPostLink(null);
    if (!supportsImageClipboard()) {
      notify({ type: 'info', id: SHARE_TOAST_ID, title: t('actions.copyUnsupported'), description: t('actions.postUnsupportedBody') });
      return;
    }
    const copying = copyShareResult(() => blob);
    const tab = window.open('about:blank', '_blank');
    try {
      if ((await copying) !== 'image') throw new Error('image clipboard unavailable');
    } catch {
      tab?.close();
      if (runIdRef.current !== runId) return;
      notify({ type: 'error', id: SHARE_TOAST_ID, title: t('actions.copyFailed'), description: t('actions.postFailedBody') });
      return;
    }
    const id = await linkId();
    if (runIdRef.current !== runId) {
      tab?.close();
      return;
    }
    const link = shareLink(id);
    const intent = postIntentUrl(circlePostText(shown.members, { link, sharer }));
    if (id === null) {
      notify({ type: 'error', id: SHARE_TOAST_ID, title: t('actions.linkFailed'), description: t(tab ? 'actions.linkFailedBody' : 'actions.linkFailedOpenXBody') });
    } else {
      notify({ type: 'success', id: SHARE_TOAST_ID, title: t(tab ? 'actions.copiedForPost' : 'actions.copiedOpenX') });
    }
    if (tab) {
      tab.opener = null;
      tab.location.href = intent;
    } else {
      setPostLink({ blocked: intent });
    }
    trackShared('post');
  };

  const share = async (action: 'copy' | 'download' | 'post') => {
    if (!actionable || sharing) return;
    const shown = actionable;
    const runId = runIdRef.current;
    pressedRef.current = document.activeElement;
    setSharing(action);
    try {
      const blob = exportPng(shown);
      if (action === 'download') {
        try {
          saveImageBlob(await blob, `x-circle-${shown.owner.handle}.png`);
          trackShared('download');
          if (runIdRef.current === runId) {
            setPostLink('ready');
            notify({ type: 'success', id: SHARE_TOAST_ID, title: t('actions.saved') });
          }
        } catch {
          if (runIdRef.current === runId) notify({ type: 'error', id: SHARE_TOAST_ID, title: t('actions.downloadFailed') });
        }
      } else if (action === 'copy') {
        await copyImage(blob, runId);
      } else {
        // Only a final circle posts (see postReady): its link, or one retry of a failed save.
        const link = done?.drawn === shown ? done.link : undefined;
        await postOnX(shown, blob, async () => link ?? saveLink(shown), runId);
      }
    } finally {
      // A newer submit already reset the busy state; the superseded action leaves it alone.
      if (runIdRef.current === runId) setSharing(null);
    }
  };

  const idle = run.phase === 'idle';
  const ctaAction = viewingSaved ? 'shared' : done ? 'finished' : 'bottom';
  // A read that stopped before the profile arrived still has the owner of its partial circle.
  const cardOwner = owner ?? failed?.live?.owner ?? null;
  // Post on X links to the saved final circle: it waits until the build is final and saved.
  const postReady = done !== null && done.link !== undefined;
  const preparingLink = actionable !== null && !postReady && !failed;
  const imageAlt = owner ? t('square.imageAlt', { handle: owner.handle }) : '';
  const offered = postLink === 'ready';
  const faces = drawn?.members.filter((member) => member.avatar).slice(0, 3) ?? [];
  const trackCta = () => track('cta_clicked', { feature: 'x_circle', surface: 'x_circle', action: ctaAction });

  return (
    <main className={`${roastSharedStyles.roastMain} ${roastSharedStyles.page}`}>
      <RoastHero
        title={t.rich('hero.title', { em: (chunks) => <em>{chunks}</em> })}
        lead="See who you talk with most on X. Free, no sign-up."
        cta="Draw my circle"
        busy={run.phase === 'running'}
        disabledWhileBusy={false}
        inputRef={inputRef}
        onSubmit={(handle, raw) => void start(handle, raw)}
      />

      <section className={`${roastSharedStyles.stage} ${styles.stage}`} id="circle" data-idle={idle || undefined}>
        {!idle && (
          <article className={roastSharedStyles.inspector}>
            <XProfileCard
              profile={cardOwner ? ownerProfile(cardOwner) : null}
              idleProfile={idleProfile}
              loading={run.phase === 'running'}
              variant="circle"
            />
          </article>
        )}
        <aside className={`${roastSharedStyles.feedColumn} ${styles.squareColumn}`}>
          <div className={styles.sticky}>
            <div className={styles.card} data-drawn={drawn ? '' : undefined}>
              <div ref={squareRef} className={styles.square} data-loading={(running && !drawn) || undefined}>
                {drawn ? (
                  <>
                    <LiveCircle owner={drawn.owner} members={drawn.members} label={imageAlt} />
                    {done?.picture && (
                      // eslint-disable-next-line @next/next/no-img-element -- in-memory canvas export (blob URL)
                      <img key={done.picture.url} src={done.picture.url} alt={imageAlt} />
                    )}
                  </>
                ) : (
                  <div className={styles.rings} aria-hidden="true">
                    {RING_DOTS.map((dot, index) => (
                      <i key={index} style={{ left: `${dot.x}%`, top: `${dot.y}%`, width: `${dot.d}%`, height: `${dot.d}%` }} />
                    ))}
                  </div>
                )}
                {failed && (
                  <p className={`${styles.progress} ${styles.stopped}`} role="alert">
                    <span>{failed.message}</span>
                    <Button type="button" variant="secondary" onClick={() => void start(failed.handle, failed.handle)}>
                      {t('square.retry')}
                    </Button>
                  </p>
                )}
              </div>
              {/* The share panel is the foot of the picture; from the start of a run until it can act it
                  is a skeleton of the same height (pulsing while reading). */}
              {actionable ? (
                <div className={`${styles.actions} pm-appear`} role="group" aria-label={t('actions.label')}>
                  {/* The shared Button owns the busy treatment (centred spinner, same geometry) through `loading`. */}
                  <Button type="button" variant="panel" onClick={() => void share('post')} disabled={sharing !== null || !postReady} loading={sharing === 'post' || preparingLink}>
                    <IconX size={17} style={{ marginBlock: 1.5 }} />
                    <span>{t('actions.post')}</span>
                  </Button>
                  <Button type="button" variant="panel" onClick={() => void share('download')} disabled={sharing !== null} loading={sharing === 'download'}>
                    <IconDownload size={20} />
                    <span>{t('actions.download')}</span>
                  </Button>
                  <Button type="button" variant="panel" onClick={() => void share('copy')} disabled={sharing !== null} loading={sharing === 'copy'}>
                    <IconCopy size={20} />
                    <span>{t('actions.copy')}</span>
                  </Button>
                  {postLink && (
                    <p className={styles.postLink} role="status">
                      <span>{t(offered ? 'actions.postReady' : 'actions.copiedOpenX')}</span>
                      <Button asChild variant="pill" className={styles.openX}>
                        <a
                          href={postLink === 'ready' ? postIntentUrl(`My X circle. Who's in yours?\n${shareLink(done?.link, 'download')}`) : postLink.blocked}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={offered ? () => trackShared('post') : undefined}
                        >
                          <IconX size={14} />
                          <span>{t('actions.openX')}</span>
                        </a>
                      </Button>
                    </p>
                  )}
                </div>
              ) : !idle && (
                <div
                  className={styles.actionsSkeleton}
                  data-testid="x-circle-actions-skeleton"
                  data-state={running ? 'loading' : 'idle'}
                  aria-hidden="true"
                >
                  <i />
                  <i />
                  <i />
                </div>
              )}
            </div>
            {ctaAction === 'finished' && (
              <div className={`${styles.signIn} ${ctaStyles.cta}`}>
                <LandingCta
                  cta={t('finalCta.cta')}
                  href={X_CIRCLE_LOGIN_PATH}
                  onClick={trackCta}
                  plus
                  lead={(
                    <span className={styles.faces} aria-hidden="true">
                      {faces.map((member) => (
                        // eslint-disable-next-line @next/next/no-img-element -- provider avatar, the one the circle already loaded
                        <img key={member.handle} src={member.avatar ?? ''} alt="" crossOrigin="anonymous" />
                      ))}
                    </span>
                  )}
                />
              </div>
            )}
          </div>
        </aside>
        <div className={styles.birdCell}>
          <RoastMascot
            remark={remark}
            image={ownBird === 'hug'
              ? { src: '/x-circle/paper-hug.webp', alt: 'A cheerful orange canary opening its wings for a hug' }
              : { src: '/x-circle/paper-wave.webp', alt: 'A cheerful orange canary waving hello' }}
          />
        </div>
      </section>

      {/* The visitor's own finished circle has its sign-in button under the share panel instead. */}
      {ctaAction !== 'finished' && <Closing flush href={X_CIRCLE_LOGIN_PATH} onClick={trackCta} />}

      {faq}
    </main>
  );
}
