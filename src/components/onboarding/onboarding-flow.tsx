'use client';

import { useTranslations } from 'next-intl';
import Image from 'next/image';
import { ArrowLeft, ArrowRight, Check, Globe, Pencil, UserRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { Textarea } from '@/components/ui/textarea';
import { Spinner } from '@/components/ui/spinner';
import { CompletionScreen } from './completion-screen';
import type { Status } from '@/lib/onboarding/types';
import { WritingDnaCard } from './writing-dna-card';
import { useOnboardingFlow } from './use-onboarding-flow';
import styles from './onboarding.module.css';

export function OnboardingFlow({ initialStatus, extensionUrl }: { initialStatus: Status | null; extensionUrl: string | null }) {
  const t = useTranslations('onboarding');
  const flow = useOnboardingFlow(initialStatus, extensionUrl);
  const { status, step, busy } = flow;
  const picked = status?.votes.length ?? 0;
  const continueBlocked = (step === 'writing_dna' && picked < 6) || (step === 'profile' && !flow.profile.trim());
  const continueButton = <Button notAllowed={continueBlocked} disabled={!!busy || continueBlocked || (step === 'profile' && flow.profile.trim().length > 500)} aria-busy={busy === 'profile' || busy === 'complete' || undefined}
    onClick={() => step === 'profile' ? void flow.saveProfile() : void flow.complete()}>
    <span>{step === 'extension' ? t('extension.haveIt') : t('continue')}</span><ArrowRight aria-hidden="true" />
  </Button>;
  const steps = ['writing_dna', 'profile', ...(extensionUrl ? ['extension'] : [])];
  const index = steps.indexOf(step);
  const card = status?.deck.cards.find((card) => !status.votes.some((vote) => vote.postId === card.postId));
  const dnaFailed = flow.loadFailed || status?.deck.status === 'empty' || status?.deck.status === 'unavailable';
  const dnaShortage = !flow.loadFailed && status?.deck.status === 'empty';
  const Icon = step === 'writing_dna' ? Pencil : step === 'profile' ? UserRound : Globe;
  const finalVote = busy === 'vote' && status?.votes.length === 5;
  const profilePending = status?.profile.state === 'pending' && ['pending', 'active'].includes(status.profile.draft.status);
  const hasDraft = status?.profile.draft.status === 'ready' && Boolean(status.profile.draft.text);
  // The About me intro says what the field holds: a draft on its way, a ready draft, or nothing to start from.
  const introKey = step !== 'profile' || hasDraft ? step : profilePending ? 'profile.drafting' : 'profile.empty';

  if (step === 'complete') return <CompletionScreen />;

  return <div className={styles.root}>
    <header className={styles.steps} aria-label={t('progress')}><ol className={styles.stepsInner}>{steps.map((item, itemIndex) => <li key={item} className={`${styles.step} ${itemIndex <= index ? styles.activeStep : ''}`} aria-current={itemIndex === index ? 'step' : undefined}>
      {itemIndex > 0 ? <span className={`${styles.stepLine} ${itemIndex <= index ? styles.doneLine : ''}`} /> : null}
      <span className={styles.stepDot}>{itemIndex < index ? <Check size={8} aria-hidden="true" /> : null}</span><span>{t(`steps.${item}`)}</span>
    </li>)}</ol></header>
    <main className={styles.main} data-scrollbar="visible"><section className={`${styles.stage} ${step === 'writing_dna' ? styles.dnaStage : ''} ${step === 'profile' ? styles.profileStage : ''}`}>
      <div className={styles.intro}><div className={styles.introIcon}><Icon size={24} aria-hidden="true" /></div><h1 id="onboarding-stage-title">{t(`${introKey}.title`)}</h1><p role={step === 'profile' ? 'status' : undefined}>{t(`${introKey}.description`)}</p></div>
      {step === 'writing_dna' ? card ? <div className={styles.dnaContent}>
        <WritingDnaCard key={card.postId} card={card} busy={!!busy} onVote={flow.vote} />
        {finalVote ? <div className={styles.saving} role="status"><Spinner aria-hidden="true" />{t('savingPicks')}</div> : null}
      </div> : <div className={styles.cardSlot}>{dnaFailed
        ? <div className={styles.loadingDna}>{dnaShortage ? <p role="status">{t('examplesShortage')}</p> : null}<Button variant="secondary" disabled={!!busy || flow.retrying} aria-busy={flow.retrying || undefined} onClick={() => void flow.retry()}><span>{t(dnaShortage ? 'prepareExamples' : 'retry')}</span></Button></div>
        : <div className={styles.loadingDna} role="status"><Spinner aria-hidden="true" />{t('loadingPosts')}</div>}</div> : null}
      {step === 'profile' ? <div className={`${styles.panel} ${styles.profilePanel}`}>
        <label htmlFor="onboarding-about">{t('profile.label')}</label>
        <Textarea id="onboarding-about" value={flow.profile} maxLength={500} aria-describedby="onboarding-count" aria-invalid={flow.profile.trim().length > 500 || undefined}
          disabled={busy === 'profile'} onChange={(event) => flow.editProfile(event.target.value)} />
        <div className={styles.counter} id="onboarding-count">{flow.profile.length}/500</div>
      </div> : null}
      {step === 'extension' && extensionUrl ? <div className={`${styles.panel} ${styles.extensionPanel}`}>
        <div className={styles.extensionShot}>
          <Image className={styles.shotDark} src="/onboarding/extension-dark.png" alt="" width={1500} height={750} sizes="(max-width: 720px) 100vw, 640px" unoptimized />
          <Image className={styles.shotLight} src="/onboarding/extension-light.png" alt="" width={1500} height={750} sizes="(max-width: 720px) 100vw, 640px" unoptimized />
        </div>
        <div className={styles.benefits}>{['composer', 'replies', 'credits'].map((key) => <span key={key}>{t(`extension.points.${key}`)}</span>)}</div>
        <Button asChild className={styles.install}><a href={extensionUrl} target="_blank" rel="noopener noreferrer"><Globe aria-hidden="true" /><span>{t('extension.install')}</span></a></Button>
      </div> : null}
    </section></main>
    <footer className={styles.footer}><div className={`${styles.footerInner} ${step === 'writing_dna' ? styles.dnaFooter : ''}`}>
      <div className={styles.footerLeft}>{step === 'extension' ? <Button variant="ghost" iconOnly="phone" disabled={!!busy} onClick={flow.back} aria-label={t('back')}><ArrowLeft aria-hidden="true" /><span>{t('back')}</span></Button> : null}</div>
      <div className={styles.footerMiddle}>{step === 'writing_dna' ? <div className={styles.dnaCounter}><div className={styles.progress}><span>{t('cardsProgress', { count: picked })}</span><div className={styles.progressTrack}><div style={{ width: `${picked / 6 * 100}%` }} /></div></div></div> : null}</div>
      <div className={styles.footerRight}>{continueBlocked && step === 'writing_dna' ? <Hint label={t('writing_dna.continueHint')}><span className={styles.continueWrap}>{continueButton}</span></Hint> : continueButton}</div>
    </div></footer>
  </div>;
}
