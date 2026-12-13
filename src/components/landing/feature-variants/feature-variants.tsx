'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import Image from 'next/image';
import { ArrowDownRight } from 'lucide-react';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { ChartSvg } from '@/components/dash/x-analytics/gain-chart';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { AtIcon } from '@/components/ui/at-icon';
import { BrainIcon } from '@/components/ui/brain-icon';
import { TypewriterGlyph } from '@/components/ui/composer-icons';
import { PanelToggleIcon } from '@/components/ui/panel-toggle-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { ReplyIcon } from '@/components/ui/reply-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { featureShot } from '@/lib/public-image-variants';
import { extensionInstallUrl } from '@/lib/extension-availability';
import { PublicContainer } from '@/components/ui/public-container';
import { Button } from '@/components/ui/button';
import { TypedText } from '@/components/blog/motion/typed-text';
import { ResponsiveShot } from '../responsive-shot';
import b from './features-bento.module.css';

/** The landing features: nine features in four groups (landing.features), as illustrated workflows. */

export const GROUPS = [
  { key: 'engage', items: ['feeds', 'mentions', 'myReplies'] },
  { key: 'create', items: ['composer', 'postStudio', 'voice', 'context'] },
  { key: 'grow', items: ['analytics'] },
  { key: 'onX', items: ['extension'] },
] as const;
type GroupKey = (typeof GROUPS)[number]['key'];
export type ItemKey = (typeof GROUPS)[number]['items'][number];

const accent = (chunks: ReactNode) => <span className="rbp-copy-accent">{chunks}</span>;

function Shot({ slug, alt, sizes }: { slug: string; alt: string; sizes: string }) {
  return (
    <>
      <ResponsiveShot image={featureShot(slug, 'dark')} alt={alt} sizes={sizes} pictureClassName={b.shotDark} imgClassName={b.shot} deferred afterFirstScreen />
      <ResponsiveShot image={featureShot(slug, 'light')} alt={alt} sizes={sizes} pictureClassName={b.shotLight} imgClassName={b.shot} deferred afterFirstScreen />
    </>
  );
}

/* ---------- A: illustrated workflows ---------- */

export const FEATURE_ICONS = {
  feeds: RssIcon, mentions: AtIcon, myReplies: ReplyIcon,
  composer: TypewriterGlyph, postStudio: QuillWrite01Icon, voice: AI_ICONS.dictate, context: BrainIcon,
  analytics: AirdropIcon,
  extension: ({ size }: { size?: number }) => <PanelToggleIcon size={size} side="right" />,
};

function WorkflowScene({ group }: { group: GroupKey }) {
  const t = useTranslations('landing.features');

  if (group === 'engage') {
    return (
      <div className={b.scene}>
        <span className={b.sceneLabel}>{t('bento.engage')}</span>
        <div className={b.engageStage}>
          <Image src="/landing/features/engage-signal.webp" width={720} height={480} sizes="(max-width: 639px) 65vw, 300px" alt="" />
          <div className={b.engageThread}>
            <div className={b.threadPost}>
              <span className={b.threadLabel}><RssIcon size={15} />{t('bento.engageMatch')}</span>
              <p>{t('bento.engagePost')}</p>
            </div>
            <div className={b.threadPost}>
              <span className={b.threadLabel}><ReplyIcon size={15} />{t('bento.extensionPreview')}</span>
              <TypedText as="p" text={t('bento.reply')} />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (group === 'create') {
    const steps = ['voice', 'context', 'composer'] as const;
    return (
      <div className={b.scene} data-reveal-group>
        <span className={b.sceneLabel}>{t('bento.create')}</span>
        <div className={b.route} data-reveal="up">
          {steps.map((item, i) => {
            const Icon = FEATURE_ICONS[item];
            return (
              <div className={b.node} key={item}>
                <Icon size={22} aria-hidden />
                <strong>{t(`items.${item}.title`)}</strong>
                {item === 'voice' ? (
                  <span className={b.waveform} aria-hidden>
                    {[35, 65, 45, 90, 100, 50, 75, 30].map((level, index) => (
                      <i key={index} style={{ '--level': `${level}%` } as CSSProperties} />
                    ))}
                  </span>
                ) : <small>{t(`bento.step.${item}`)}</small>}
                {i < steps.length - 1 && <span className={`${b.connector} draw-line`} aria-hidden />}
              </div>
            );
          })}
        </div>
        <div className={b.studioResult} data-reveal="up">
          <Image src="/landing/features/studio-review.webp" width={720} height={480} sizes="(max-width: 639px) 45vw, 340px" alt="" />
          <div>
            <strong>{t('items.postStudio.title')} · {t('items.postStudio.review')}</strong>
            <p>{t('bento.review')}</p>
          </div>
        </div>
      </div>
    );
  }

  if (group === 'grow') return <GrowthScene />;

  return (
    <div className={b.xScene}>
      <Shot slug="extension" alt={t('items.extension.title')} sizes="(max-width: 639px) 90vw, 465px" />
    </div>
  );
}

const GROWTH_POINTS = {
  previousPeriod: [400, 580, 460, 890, 720, 980, 1170],
  currentPeriod: [720, 900, 810, 1410, 1250, 1530, 1780],
};

function GrowthScene() {
  const t = useTranslations('landing.features.bento');
  const format = useFormatter();
  const points = (period: keyof typeof GROWTH_POINTS, start: number) => GROWTH_POINTS[period].map((value, index) => ({
    day: `2026-04-${String(index + start).padStart(2, '0')}`,
    value,
  }));
  const total = (period: keyof typeof GROWTH_POINTS) => format.number(GROWTH_POINTS[period].reduce((sum, value) => sum + value, 0));
  return (
    <div className={b.scene}>
      <span className={b.sceneLabel}>{t('grow')}</span>
      <div className={b.growthReadout}>
        <div className={b.growthNumber}>
          <strong>{total('currentPeriod')}</strong>
          <span>{t('impressions')}</span>
        </div>
        <div className={b.growthPlot}>
          <ChartSvg
            points={points('currentPeriod', 8)}
            mode="line"
            timezone="UTC"
            resetKey="growth-example"
            window={{ previous: points('previousPeriod', 1), labels: { current: t('currentPeriod'), previous: t('previousPeriod') } }}
            mini
          />
        </div>
        <div className={b.growthPeriods}>
          <span>{t('previousPeriod')} <strong>{total('previousPeriod')}</strong></span>
          <span>{t('currentPeriod')} <strong>{total('currentPeriod')}</strong></span>
        </div>
      </div>
    </div>
  );
}

export function FeaturesBento() {
  const t = useTranslations('landing.features');
  const extensionUrl = extensionInstallUrl();
  return (
    <PublicContainer as="section" id="features" className={b.section} aria-labelledby="features-title">
      <header className={b.header}>
        <h2 id="features-title">{t('sectionLabel')}</h2>
        <nav className={b.nav} aria-label={t('groupsLabel')}>
          {GROUPS.map(({ key }) => (
            <a key={key} href={`#workflow-${key}`}>{t(`groups.${key}.label`)} <ArrowDownRight size={14} aria-hidden /></a>
          ))}
        </nav>
      </header>
      <div className={b.workflows}>
        {GROUPS.map(({ key, items }) => (
          <section key={key} id={`workflow-${key}`} className={[b.group, items.length > 1 && b.wide, key === 'create' && b.create].filter(Boolean).join(' ')} aria-labelledby={`workflow-${key}-title`}>
            <div>
              <span className={b.kicker}>{t(`groups.${key}.label`)}</span>
              <h3 id={`workflow-${key}-title`} className={b.heading}>
                {t.rich(key === 'onX' ? 'bento.extensionTitle' : `groups.${key}.title`, { accent })}
              </h3>
              <dl className={b.items}>
                {items.map((item) => {
                  const Icon = FEATURE_ICONS[item];
                  return (
                    <div key={item} className={b.item}>
                      <dt><Icon size={16} aria-hidden />{t(`items.${item}.title`)}</dt>
                      <dd>{t(`items.${item}.description`)}</dd>
                      {item === 'extension' && <dd>{t('items.extension.tools')}</dd>}
                    </div>
                  );
                })}
              </dl>
            </div>
            <WorkflowScene group={key} />
            {key === 'onX' && extensionUrl && (
              <div>
                <Button asChild>
                  <a href={extensionUrl} target="_blank" rel="noopener noreferrer">{t('items.extension.cta')}</a>
                </Button>
              </div>
            )}
          </section>
        ))}
      </div>
    </PublicContainer>
  );
}
