'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { FeatureSections } from '@/components/landing/feature-sections';
import { RoastFloatingActions } from './roast-floating-actions';
import { RoastMascot } from './roast-mascot';
import { RoastPhone } from './roast-phone';
import { RoastScore } from './roast-score';
import { XProfileCard } from './x-profile-card';
import { useReducedMotion } from './use-reduced-motion';
import { returnsToInput, useRoastRun, type RoastRunSource } from './use-roast-run';
import { RoastGrowthBlock, RoastHero } from './roast-shared';
import { IDLE_REMARK } from '@/lib/twitter-roast/remarks';
import { ROAST_RESULT_ATTR } from '@/lib/twitter-roast/share-result';
import type { RoastProfile, RoastRefusal, RoastRunFailure } from '@/lib/twitter-roast/types';
import { dismissToast, notify } from '@/lib/toast';
import styles from './roast.module.css';
import sharedStyles from './roast-shared.module.css';

/** The stage's single-column breakpoint (`roast.module.css`): the score sits below the phone. */
const SINGLE_COLUMN_QUERY = '(max-width: 760px)';

 
const FAILURE_TOAST_ID = 'roast-failure';

/** Reader failure code -> its named copy; any other code keeps the generic unavailable line. */
const FAILURE_COPY_KEY: Record<
  string,
  'failure.notFound' | 'failure.suspended' | 'failure.protected' | 'failure.timelineUnreadable'
> = {
  not_found: 'failure.notFound',
  suspended: 'failure.suspended',
  protected: 'failure.protected',
  timeline_unreadable: 'failure.timelineUnreadable',
};



export function RoastExperience({
  idleProfile,
  dataSource = 'mock',
  providerMode: serverProviderMode = 'demo',
  refusalCopy,
  guide,
}: {
  idleProfile: RoastProfile;
  dataSource?: RoastRunSource;
  

  providerMode?: 'demo' | 'live';
   
  refusalCopy?: Record<RoastRefusal, string>;
   
  guide?: ReactNode;
}) {
  // Reduced motion is resolved BEFORE the run hook: the reveal pace is part of the motion
  // contract, so the same preference that removes the count-up also removes the staged walk -
   
  const reducedMotion = useReducedMotion();
  const { state, providerMode, active, revealing, submit, retry, disableFollow, followingRef } =
    useRoastRun(dataSource, serverProviderMode, !reducedMotion);
   
  // the sample dataset; a live run presents the fetched profile and posts, so the demo
  // note and the per-card Demo chips would be a lie.
  const demoDisclosure = providerMode !== 'live';
  const t = useTranslations('postAudit');
  const scoreRef = useRef<HTMLDivElement | null>(null);
  const heroButtonRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const growthRef = useRef<HTMLElement | null>(null);
   
  const busy = active || state.retrying;
  const prevPhaseRef = useRef(state.phase);
  const scoreScrolledRef = useRef(false);
  const programmaticScrollUntil = useRef(0);
   
  // re-raised on every refused attempt - `refusals` counts them) and keeps the same honest line
  // in the score card.
  const refusalNotice = state.refusal !== null && refusalCopy ? refusalCopy[state.refusal] : undefined;
  const refusals = state.refusals;
  useEffect(() => {
    if (refusalNotice !== undefined) notify({ type: 'error', title: refusalNotice, id: 'roast-refusal' });
  }, [refusalNotice, refusals]);

   
  // `failure` is a fresh object per failed run, and the ref keeps a re-render (or a changed `t`)
  // from raising it again. An account that cannot be audited also returns focus to the field, which
  // still holds what the visitor typed.
  const failure = state.failure;
  const notifiedFailureRef = useRef<RoastRunFailure | null>(null);
  useEffect(() => {
    if (failure === null || notifiedFailureRef.current === failure) return;
    notifiedFailureRef.current = failure;
    const copyKey = Object.hasOwn(FAILURE_COPY_KEY, failure.code) ? FAILURE_COPY_KEY[failure.code] : undefined;
    notify({
      type: 'error',
      id: FAILURE_TOAST_ID,
      title: copyKey === undefined ? t('unavailable') : t(copyKey, { handle: failure.handle }),
    });
    if (returnsToInput(failure)) inputRef.current?.focus();
  }, [failure, t]);

  // Any manual page scroll during an active run - or while its stamps still drain after the
  // terminal event (F9) - disables auto-follow (the soft scroll to the stage, the feed follow
  // and the final scroll to the score) for the rest of the run. Programmatic scrolls mark a
  // guard window.
  const listening = active || revealing;
  useEffect(() => {
    if (!listening) return;
    const onScroll = () => {
      if (performance.now() >= programmaticScrollUntil.current) followingRef.current = false;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [listening, followingRef]);

  // Phase-directed page scrolls: soft scroll to the bird/phone zone when the
  // analysis starts, final scroll to the score on completion - only while the
  // visitor is still following. Reduced motion: no auto-scrolls at all.
   
  // scroll to the score waits for the end of the drain there (the percent itself renders at
  // once); side by side, both stay in view and the scroll happens at completion.
  useEffect(() => {
    const phase = state.phase;
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (phase !== 'completed') scoreScrolledRef.current = false;
    if (reducedMotion) return;
    if (phase === 'analyzing' && prev !== 'analyzing' && followingRef.current) {
      const stage = document.getElementById('verdict');
      if (stage) {
        programmaticScrollUntil.current = performance.now() + 900;
        stage.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
    if (phase !== 'completed' || scoreScrolledRef.current || !followingRef.current) return;
    if (state.draining && window.matchMedia(SINGLE_COLUMN_QUERY).matches) return;
    scoreScrolledRef.current = true;
    const score = scoreRef.current;
    if (score) {
      programmaticScrollUntil.current = performance.now() + 900;
      score.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [state.phase, state.draining, reducedMotion, followingRef]);

  return (
    <main className={sharedStyles.roastMain}>
      <RoastHero
        title={<>Roast my <em>Twitter</em></>}
        lead={t('hero.lead')}
        cta="Roast me"
        busy={busy}
        inputRef={inputRef}
        buttonRef={heroButtonRef}
        onSubmit={(handle) => {
           
          dismissToast(FAILURE_TOAST_ID);
          submit(handle ?? '');
        }}
      >
        {demoDisclosure && <small className={styles.demoNote}>Demo preview. Sample profile and posts.</small>}
      </RoastHero>

      <RoastFloatingActions
        heroButtonRef={heroButtonRef}
        inputRef={inputRef}
        growthBlockRef={growthRef}
        busy={busy}
      />

      {
}
      <section className={sharedStyles.stage} id="verdict" {...{ [ROAST_RESULT_ATTR]: '' }}>
        <article className={sharedStyles.inspector}>
          <XProfileCard profile={state.profile} idleProfile={idleProfile} loading={active} />
        </article>
        <aside className={sharedStyles.feedColumn}>
          <RoastPhone
            profile={state.profile}
            posts={state.posts}
            verdicts={state.revealed}
            revealing={revealing}
            demoDisclosure={demoDisclosure}
            disableFollow={disableFollow}
            reducedMotion={reducedMotion}
            swipeIndex={state.reveals}
            follow={state.follow}
            halted={!active && state.phase !== 'idle'}
          />
        </aside>
        <div className={sharedStyles.summaryRow}>
          <RoastScore
            phase={state.phase}
            providerMode={demoDisclosure ? 'demo' : 'live'}
            score={state.score}
            reducedMotion={reducedMotion}
            onRetry={retry}
            handle={state.profile?.handle ?? null}
            scoreRef={scoreRef}
            note={refusalNotice}
            busy={state.retrying}
          />
          <RoastMascot remark={state.remark || IDLE_REMARK} />
        </div>
      </section>

      {guide}

      { }
      <div className={sharedStyles.features}>
        <FeatureSections density="compact" />
      </div>

      <RoastGrowthBlock sectionRef={growthRef} />
    </main>
  );
}
