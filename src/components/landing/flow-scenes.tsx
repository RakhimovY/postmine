'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Mic } from 'lucide-react';
import { IconVerified } from '@/components/app/icons';
import { BrandMark } from '@/components/brand/logo';
import { BarChartIcon } from '@/components/ui/bar-chart-icon';
import { FavouriteIcon } from '@/components/ui/favourite-icon';
import { Link01Icon } from '@/components/ui/link-01-icon';
import { ReplyIcon } from '@/components/ui/reply-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { UserGroupIcon } from '@/components/ui/user-group-icon';
import { ViewIcon } from '@/components/ui/view-icon';
import { FACES, PRODUCT_PAGE, variantSrc } from '@/lib/public-image-variants';
import s from './flow-scenes.module.css';
import { Spoken, type SpokenLine } from './screens';
import screens from './screens.module.css';

/**
 * The small living pieces inside the cards of the flow block. Each is a real part of the product with the demo data of the
 * captures, on the tint of the product's own metric cards. The card name says the same in text, so all of it is decoration.
 */
type Tint = 'blue' | 'pink' | 'green' | 'orange';
const at = (i: number) => ({ '--i': i }) as CSSProperties;

function Scene({ tint, className, children }: { tint?: Tint; className: string; children: ReactNode }) {
  return <div className={`${s.scene} ${className}`} data-tint={tint} aria-hidden="true">{children}</div>;
}

function Face({ who, size, style }: { who: keyof typeof FACES; size: number; style?: CSSProperties }) {
  return <img className={s.face} style={style} src={variantSrc(FACES[who], 'webp')} width={size} height={size} alt="" loading="lazy" decoding="async" />;
}

function PostsScene() {
  const t = useTranslations('landing.flow.scenes');
  return (
    <Scene tint="blue" className={s.posts}>
      <i /><i />
      <div className={s.post}>
        <p className={s.author}><Face who="yerke" size={22} /><b>Yerke</b><IconVerified size={14} /><span>@buildwithyerke</span></p>
        <p>{t('post')}</p>
        <p className={s.counts}><span><ReplyIcon size={14} />9</span><span><FavouriteIcon size={14} />45</span><span><BarChartIcon size={14} />580</span></p>
      </div>
    </Scene>
  );
}

const WAVE = [5, 9, 14, 8, 17, 11, 20, 13, 7, 16, 22, 12, 18, 9, 15, 21, 10, 6, 13, 8];
function VoiceScene() {
  const t = useTranslations('landing.tour');
  const [first] = t.raw('spoken') as SpokenLine[];
  return (
    <>
      {/* The one place where a reader hears what is said: one language, once. */}
      <span className="visually-hidden" lang={first.lang}>{first.text}</span>
      <Scene tint="pink" className={s.voice}>
        <div className={s.capsule}><span>{WAVE.map((height, i) => <i key={i} style={{ ...at(i), height }} />)}</span><b>0:02</b><em /></div>
        <p><Spoken /></p>
      </Scene>
    </>
  );
}

function TopicsScene() {
  const t = useTranslations('landing.flow.scenes');
  return (
    <Scene tint="green" className={s.topics}>
      <div>{(['marta', 'samir', 'aiko', 'tom', 'lena'] as const).map((who, i) => <span key={who} style={at(i)}><Face who={who} size={40} /></span>)}</div>
      <p><span><RssIcon size={14} />{t('topic')}</span><span><UserGroupIcon size={14} />{t('people')}</span></p>
    </Scene>
  );
}

function ProductScene() {
  return (
    <Scene tint="orange" className={s.product}>
      <p><BrandMark size={18} loading="lazy" />postmine.tech<Link01Icon size={14} /></p>
      <div>{(['light', 'dark'] as const).map((theme) => <img key={theme} className={screens.themed} data-theme={theme} src={variantSrc(PRODUCT_PAGE[theme], 'webp')} width={PRODUCT_PAGE[theme].width} height={PRODUCT_PAGE[theme].height} alt="" loading="lazy" decoding="async" />)}</div>
    </Scene>
  );
}

function FindsScene() {
  const t = useTranslations('landing.flow.scenes');
  return (
    <Scene tint="green" className={s.finds}>
      <p><Face who="lena" size={26} /><span>{t('found')}</span></p>
      <p><span>{t('reply')}</span><Face who="yerke" size={26} /></p>
    </Scene>
  );
}

function WritesScene() {
  const t = useTranslations('landing.flow.scenes');
  return (
    <Scene tint="orange" className={s.writes}>
      <p>{t('draft').split(' ').map((word, i) => <span key={i} style={at(i)}>{word} </span>)}</p>
      <div><b>{t('actions.draft')}</b><b>{t('actions.schedule')}</b><b>{t('actions.post')}</b></div>
    </Scene>
  );
}

function PlansScene() {
  const t = useTranslations('landing.flow.scenes');
  return (
    <Scene tint="blue" className={s.plans}>
      {(t.raw('days') as string[]).map((day, i, days) => (
        <div key={day}>
          <b>{day}</b>
          <p><span data-landing={i === days.length - 1 || undefined}><Face who="yerke" size={18} />10:00</span></p>
          <p>1:30</p>
        </div>
      ))}
    </Scene>
  );
}

function MeasuresScene() {
  const t = useTranslations('landing.flow.scenes');
  const tour = useTranslations('landing.tour');
  return (
    <Scene className={s.measures}>
      <div data-tint="blue">
        <span><ViewIcon size={16} />{t('metrics.impressions')}</span>
        <p><b>2.7k</b><small>{tour('example')}</small></p>
        <svg viewBox="0 0 120 36" preserveAspectRatio="none"><path d="M0 28 L20 21 L40 25 L60 12 L80 19 L100 9 L120 2 V36 H0 Z" /><path pathLength={1} d="M0 28 L20 21 L40 25 L60 12 L80 19 L100 9 L120 2" /></svg>
      </div>
      <div data-tint="green">
        <span><UserGroupIcon size={16} />{t('metrics.followers')}</span>
        <p><b>110</b><i>{t('up')}</i></p>
        <small>{tour('example')}</small>
        <div>{(['lena', 'samir', 'marta', 'tom'] as const).map((who, i) => <Face key={who} who={who} size={20} style={at(i)} />)}</div>
      </div>
      <div data-tint="pink">
        <span><FavouriteIcon size={16} />{t('metrics.engagements')}</span>
        <p><b>137</b><i>{t('rise')}</i></p>
        <small>{tour('example')}</small>
        <div>{[20, 9, 7].map((size) => <FavouriteIcon key={size} size={size} />)}</div>
      </div>
    </Scene>
  );
}

/* ---------- The leaves at the end of the scheme on a phone: one living moment of each area. The card around a scene gives its tint. ---------- */

function FeedsScene() {
  const t = useTranslations('landing.flow.scenes.feed');
  return (
    <Scene className={s.feeds}>
      <div className={s.corner}>{(['marta', 'aiko', 'tom'] as const).map((who) => <Face key={who} who={who} size={20} />)}</div>
      <p><small>{t.rich('byline', { b: (chunks) => <b>{chunks}</b> })}</small><Face who="samir" size={22} /><span>{t('post')}</span></p>
      <div><span>{[0, 1, 2].map((i) => <i key={i} style={at(i)} />)}</span><p>{t('reply')}</p></div>
    </Scene>
  );
}

function ComposerScene() {
  const t = useTranslations('landing.flow.scenes');
  const tour = useTranslations('landing.tour');
  const dictation = useTranslations('dashboard.composer.dictation');
  return (
    <Scene className={s.composer}>
      <span className={`${s.corner} ${s.mic}`}><Mic size={12} strokeWidth={2.2} /></span>
      <div className={s.speaking}><Spoken part="name" /><small>{tour('said')}</small></div>
      <div className={s.switch}>{dictation('autoTranslate')}<i /></div>
      {/* What is heard. It stays a moment under "You said", then the English post takes its place. */}
      <div className={s.heard}>
        <p><Spoken part="text" /></p>
        <p>{t('post').split(' ').map((word, i) => <span key={i} style={at(i)}>{word} </span>)}<i /></p>
      </div>
    </Scene>
  );
}

const WEEK = [24, 44, 32, 66, 50, 78, 100];
function AnalyticsScene() {
  const t = useTranslations('landing.flow.scenes');
  const tour = useTranslations('landing.tour');
  return (
    <Scene className={s.analytics}>
      <div>
        <p><span>{t('top')}</span><b>{t('views')}</b></p>
        {WEEK.map((height, i) => <span key={i} style={{ ...at(i), height: `${height}%` }}>{i === WEEK.length - 1 && <Face who="yerke" size={20} />}</span>)}
      </div>
      <p><span>{t('week')}</span><span>{tour('example')}</span></p>
    </Scene>
  );
}

function StudioScene() {
  const t = useTranslations('landing.flow.scenes');
  return (
    <Scene className={s.studio}>
      <i /><i />
      <p><em>{t('fresh')}</em>{t('idea')}</p>
    </Scene>
  );
}

function AgentsScene() {
  const t = useTranslations('landing.flow');
  return (
    <Scene className={s.talk}>
      <p>{t('agents.ask')}</p>
      <p><span><BrandMark size={18} loading="lazy" />PostMine<Check size={14} strokeWidth={2.4} /></span>{t('agents.done')}</p>
      <p><em>{t('scenes.actions.draft')}</em><Face who="yerke" size={22} /><span>{t('scenes.saved')}</span></p>
    </Scene>
  );
}

export const INPUT_SCENES = { posts: PostsScene, voice: VoiceScene, topics: TopicsScene, product: ProductScene };
export const PART_SCENES = { finds: FindsScene, writes: WritesScene, plans: PlansScene, measures: MeasuresScene };
export const OUTPUT_SCENES = { feeds: FeedsScene, composer: ComposerScene, studio: StudioScene, analytics: AnalyticsScene, agents: AgentsScene };
