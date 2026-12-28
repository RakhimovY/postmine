'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChartNoAxesColumn, Check, ChevronDown, Heart, ListFilter, LoaderCircle, MessageCircle, MousePointer2, Play, Plus, Repeat2, X } from 'lucide-react';
import { BrandMark } from '@/components/brand/logo';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { Appointment01Icon } from '@/components/ui/appointment-01-icon';
import { AtIcon } from '@/components/ui/at-icon';
import { Award05Icon } from '@/components/ui/award-05-icon';
import { BrainIcon } from '@/components/ui/brain-icon';
import { TypewriterGlyph } from '@/components/ui/composer-icons';
import { Home03Icon } from '@/components/ui/home03-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { ReplyIcon } from '@/components/ui/reply-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { UserGroupIcon } from '@/components/ui/user-group-icon';
import { ViewIcon } from '@/components/ui/view-icon';
import s from './mocks.module.css';

/**
 * Coded pictures of the PostMine interface with the invented demo people of our screenshots.
 * Every scene takes `step` (0, 1, 2) and shows that moment; `wide` lays its two halves side by side.
 * They are decoration: the parent marks them aria-hidden and says the same in text.
 */

type Person = 'moon' | 'lantern' | 'seed' | 'atlas' | 'pencil';
type PostId = Exclude<Person, 'moon'>;
type SceneProps = { step: number; wide?: boolean };
type Icon = (props: { size?: number; className?: string }) => ReactNode;

const useMocks = () => useTranslations('landing.mocks');
const delay = (index: number) => ({ '--i': index }) as CSSProperties;

/** Draws its child at a fixed design size and scales it to the box. On a phone the child keeps its real size and fills the box. */
export function Fit({ width, height, className, children }: { width: number; height: number; className?: string; children: ReactNode }) {
  return (
    <div className={[s.fit, className].filter(Boolean).join(' ')} aria-hidden="true">
      <div className={s.fitInner} style={{ '--w': `${width}px`, '--h': `${height}px` } as CSSProperties}>{children}</div>
    </div>
  );
}

/* ---------- Pieces ---------- */

function Avatar({ who, small }: { who: Person; small?: boolean }) {
  return <span className={small ? `${s.avatar} ${s.avatarSmall}` : s.avatar}>{useMocks()(`people.${who}.initials`)}</span>;
}

function Who({ who, time }: { who: Person; time?: string }) {
  const t = useMocks();
  return <span className={s.who}><b>{t(`people.${who}.name`)}</b> <span>{t(`people.${who}.handle`)}{time && ` · ${time}`}</span></span>;
}

function Button({ tone, cursor, press, children }: { tone?: 'green' | 'blueSolid' | 'orange' | 'ink' | 'outline'; cursor?: number; press?: boolean; children: ReactNode }) {
  return <span className={tone ? `${s.button} ${s[tone]}` : s.button} data-cursor={cursor} data-press={press || undefined}>{children}</span>;
}

function Toast({ text, undo }: { text: string; undo?: boolean }) {
  const t = useMocks();
  return <span className={s.toast}><i><Check size={12} /></i>{text}{undo && <b>{t('undo')}</b>}</span>;
}

function Stats({ values }: { values: readonly number[] }) {
  const [replies, reposts, likes, views] = values;
  return (
    <span className={s.stats}>
      <i><MessageCircle size={15} />{replies}</i><i><Repeat2 size={15} />{reposts}</i><i><Heart size={15} />{likes}</i><i><ChartNoAxesColumn size={15} />{views}</i>
    </span>
  );
}

const STATS: Record<PostId, readonly number[]> = { lantern: [8, 2, 47, 910], seed: [4, 6, 83, 1230], atlas: [6, 3, 32, 578], pencil: [7, 5, 54, 856] };
function Post({ id, clamp }: { id: PostId; clamp?: boolean }) {
  const t = useMocks();
  return (
    <div className={s.post}>
      <Avatar who={id} />
      <div className={s.postBody}>
        <Who who={id} time={t(`posts.${id}.time`)} />
        <p className={clamp ? s.clamp : undefined}>{t(`posts.${id}.text`)}</p>
        <Stats values={STATS[id]} />
      </div>
    </div>
  );
}

/** The three AI tools in their product colours. */
function AiTools({ recording, cursor }: { recording?: boolean; cursor?: 'mic' | 'spark' }) {
  const { dictate: Dictate, stop: Stop, generate: Generate, improve: Improve } = AI_ICONS;
  return (
    <>
      <i className={recording ? s.toolStop : s.toolMic} data-cursor={cursor === 'mic' ? 0 : undefined}>{recording ? <Stop size={18} /> : <Dictate size={18} />}{recording && <DictationPill />}</i>
      <i className={s.toolGenerate} data-cursor={cursor === 'spark' ? 0 : undefined}><Generate size={18} /></i>
      <i className={s.toolImprove}><Improve size={18} /></i>
    </>
  );
}

function Tools({ gif, ...ai }: { gif?: boolean; recording?: boolean; cursor?: 'mic' | 'spark' }) {
  const { media: Media, gif: Gif, emoji: Emoji, settings: Settings } = AI_ICONS;
  return <span className={s.tools}><i><Media size={18} /></i>{gif && <i><Gif size={18} /></i>}<i><Emoji size={18} /></i><i><Settings size={18} /></i><AiTools {...ai} /></span>;
}

const TONES = ['engaging', 'humorous', 'creative', 'sarcastic', 'inspirational', 'concise'] as const;
/** The popover of the orange spark. */
function GeneratePopover({ picked }: { picked: (typeof TONES)[number] }) {
  const t = useMocks();
  return (
    <div className={`${s.popover} ${s.generate}`}>
      <span className={s.thoughts}>{t('thoughts')}<AI_ICONS.dictate size={16} className={s.toolMic} /></span>
      <small>{t('tone')}</small>
      <span className={s.tones}>
        {TONES.map((tone) => {
          const Icon = AI_ICONS[tone];
          return <span key={tone} className={s.tone} data-on={tone === picked || undefined}><Icon size={15} />{t(`tones.${tone}`)}</span>;
        })}
      </span>
      <small>{t('goal')}</small>
      <span className={s.generateFoot}><span className={s.tone}><AI_ICONS.pitch size={15} />{t('pitch')}</span><Button tone="green" cursor={0}>{t('generate')}</Button></span>
    </div>
  );
}

/** Text the AI returns: a short wait, then the whole text in one step. */
function Arrives({ text, wait }: { text: string; wait: string }) {
  return <span className={s.arrives}><span className={s.waiting}><LoaderCircle size={15} />{wait}</span><p>{text}</p></span>;
}

type ReplyState = 'empty' | 'generate' | 'text' | 'sent';
function PostCard({ id, state, reply, tone = 'concise', header, dim, clamp }: { id: PostId; state?: ReplyState; reply?: string; tone?: (typeof TONES)[number]; header?: ReactNode; dim?: boolean; clamp?: boolean }) {
  const t = useMocks();
  return (
    <article className={s.postCard} data-dim={dim || undefined} data-open={state === 'generate' || undefined}>
      {header && <span className={s.cardHeader}>{header}</span>}
      <Post id={id} clamp={clamp} />
      {state && (
        <div className={s.reply}>
          <Avatar who="moon" />
          <div className={s.postBody}>
            <Who who="moon" />
            <small className={s.replyingTo}>{t.rich('replyingTo', { handle: () => <em>{t(`people.${id}.handle`)}</em> })}</small>
            <div className={s.field}>{state === 'text' && reply ? <Arrives text={reply} wait={t('thinking')} /> : state === 'sent' && dim ? <p>{reply}</p> : <span className={s.placeholder}>{t('replyPlaceholder')}</span>}</div>
            <span className={s.replyFoot}><Tools /><span className={s.ring} /><Button tone="green" cursor={state === 'text' ? 1 : undefined}>{t('replyButton')}</Button></span>
            {state === 'generate' && <GeneratePopover picked={tone} />}
          </div>
        </div>
      )}
    </article>
  );
}

function Head({ icon: Icon, title, children }: { icon: Icon; title: string; children?: ReactNode }) {
  return <header className={s.head}><span className={s.headTitle}><Icon size={18} />{title}</span>{children}</header>;
}

function Example() {
  return <small className={s.example}>{useMocks()('example')}</small>;
}

function Segment({ on, off }: { on: string; off: string }) {
  return <span className={s.segment}><b>{on}</b><span>{off}</span></span>;
}

/* ---------- Scenes ---------- */

function FeedToolbar({ open }: { open?: boolean }) {
  const t = useMocks();
  return (
    <div className={s.toolbar}>
      <span className={s.trigger}>{t('feeds.active')}<ChevronDown size={14} />
        {open && (
          <span className={`${s.popover} ${s.menu}`}>
            {(['topic', 'people'] as const).map((kind) => (
              <span key={kind} className={s.menuGroup}>
                <small>{t(kind === 'topic' ? 'feeds.topics' : 'feeds.people')}</small>
                {(t.raw(`feeds.${kind}List`) as string[]).map((name, index) => <span key={name} data-on={(kind === 'topic' && index === 0) || undefined}>{name}{kind === 'topic' && index === 0 && <Check size={14} />}</span>)}
              </span>
            ))}
            <span className={s.menuNew}><Plus size={14} />{t('feeds.newFeed')}</span>
          </span>
        )}
      </span>
      <span className={`${s.trigger} ${s.quiet}`}>{t('feeds.keywords')}<ChevronDown size={14} /></span>
      <ListFilter size={16} />
      <span className={s.count}>{t('feeds.count')}</span>
      <Segment on={t('feeds.top')} off={t('feeds.latest')} />
    </div>
  );
}

/** My Replies: each reply under the post it answers, with its own numbers. */
function MyReplies() {
  const t = useMocks();
  const pairs = [['lantern', 'reply', [3, 0, 9, 214]], ['seed', 'mentionReply', [1, 0, 6, 132]]] as const;
  return (
    <>
      <div className={s.toolbar}><ListFilter size={16} /><span className={s.muted}>{t('myReplies.count')}</span><Example /><span className={s.count} /><Segment on={t('myReplies.recent')} off={t('myReplies.views')} /></div>
      <div className={s.columns}>
        {pairs.map(([id, text, stats], index) => (
          <article key={id} className={`${s.postCard} ${s.rise}`} style={delay(index)}>
            <Post id={id} clamp />
            <div className={s.reply}><Avatar who="moon" /><div className={s.postBody}><Who who="moon" /><p>{t(text)}</p><Stats values={stats} /></div></div>
          </article>
        ))}
      </div>
    </>
  );
}

export function FeedsScene({ step, wide }: SceneProps) {
  const t = useMocks();
  if (wide && step >= 2) return <div className={s.scene}><Head icon={ReplyIcon} title={t('myReplies.title')} /><MyReplies /></div>;
  const state: ReplyState = wide ? (step === 0 ? 'empty' : 'text') : step === 0 ? 'generate' : step === 1 ? 'text' : 'sent';
  return (
    <div className={s.scene}>
      {wide && <Head icon={RssIcon} title={t('feeds.title')} />}
      <FeedToolbar open={wide && step === 0} />
      <div className={wide ? s.columns : s.column}>
        <PostCard id="lantern" state={state} reply={t('reply')} dim={state === 'sent'} />
        <PostCard id="seed" state={wide ? 'empty' : undefined} />
      </div>
      {state === 'sent' && <Toast text={t('markedReplied')} undo />}
    </div>
  );
}

export function MentionsScene({ step }: SceneProps) {
  const t = useMocks();
  const header = <><MessageCircle size={14} />{t('repliedToYou')}</>;
  return (
    <div className={s.scene}>
      <div className={s.toolbar}><ListFilter size={16} /><span className={s.muted}>{t('mentions.count')}</span><span className={s.count} /><Segment on={t('feeds.latest')} off={t('feeds.top')} /></div>
      <div className={s.column}>
        <PostCard id="seed" header={header} state={step === 0 ? 'generate' : step === 1 ? 'text' : 'sent'} tone="engaging" reply={t('mentionReply')} />
        <PostCard id="atlas" header={header} />
      </div>
      {step >= 2 && <Toast text={t('replySent')} />}
    </div>
  );
}

const WAVE = [22, 40, 64, 34, 80, 56, 96, 70, 44, 88, 100, 62, 38, 76, 92, 50, 30, 66, 84, 46, 72, 34, 58, 26];
/** The pill above the mic while it records: bars, timer, red stop and the two switches. */
function DictationPill() {
  const t = useMocks();
  return (
    <span className={`${s.popover} ${s.pill}`}>
      <span className={s.capsule}>
        <span className={s.wave}>{WAVE.map((level, index) => <i key={index} style={{ '--level': `${level}%`, '--i': index } as CSSProperties} />)}</span>
        0:08<b />
      </span>
      <span className={s.switchRow}>{t('translate')}<i className={s.switch} /></span>
      <span className={s.switchRow}>{t('improve')}<i className={s.switch} /></span>
    </span>
  );
}

export function VoiceScene({ step, wide }: SceneProps) {
  const t = useMocks();
  const recording = step < (wide ? 2 : 1);
  return (
    <div className={s.scene} data-center="">
      <div className={s.composer} data-toggles={(wide && step === 0 && 'off') || undefined}>
        <span className={s.composerHead}><X size={18} /><Button tone="orange">{t('draft')}</Button><Button tone="blueSolid" cursor={1}>{t('schedule')}</Button><Button tone="green">{t('post')}</Button></span>
        <div className={s.composerBody}>
          <Avatar who="moon" />
          <div className={s.postBody}>
            <Who who="moon" />
            <div className={s.editor}>{recording ? <span className={s.placeholder}>{t('voice.placeholder')}</span> : <Arrives text={t('voice.text')} wait={t('voice.transcribing')} />}</div>
          </div>
        </div>
        <span className={s.composerFoot}><Tools gif recording={recording} cursor="mic" /><span className={s.ring} /></span>
      </div>
      <p className={s.spoken} data-off={!recording || undefined}><small>{t('voice.say')}</small>{t('voice.spoken')}</p>
      {!wide && step >= 2 && <Toast text={t('scheduledFor', { when: (t.raw('slots') as string[])[0] })} />}
    </div>
  );
}

function DraftCard({ index, cursor }: { index: number; cursor?: number }) {
  const t = useMocks();
  return (
    <article className={`${s.postCard} ${s.draft} ${s.rise}`} style={delay(index)}>
      <span className={s.cardHeader}><QuillWrite01Icon size={15} /><b>{t('studio.daily')}</b> · {t('studio.profile')}<span className={s.newTag}>{t('studio.new')}</span></span>
      <div className={s.post}><Avatar who="moon" /><div className={s.postBody}><Who who="moon" /><p>{(t.raw('studio.drafts') as string[])[index]}</p></div></div>
      <span className={s.draftFoot}><X size={16} /><Button tone="orange">{t('draft')}</Button><Button>{t('edit')}</Button><Button tone="blueSolid" cursor={cursor}>{t('schedule')}</Button><Button tone="green">{t('post')}</Button></span>
    </article>
  );
}

function Writers() {
  const t = useMocks();
  const writers = t.raw('studio.writerList') as Array<{ name: string; plan: string }>;
  return (
    <>
      <span className={s.blockHead}><b>{t('studio.writers', { count: writers.length })}</b><Button tone="blueSolid">{t('studio.readyMade')}</Button><Button tone="green"><Plus size={14} />{t('studio.newWriter')}</Button></span>
      {writers.map((writer, index) => (
        <div key={writer.name} className={`${s.writer} ${s.rise}`} style={delay(index)}>
          <span><b><QuillWrite01Icon size={16} />{writer.name}<span className={s.activeTag}>{t('studio.active')}</span></b><small>{writer.plan}</small></span>
          <Button tone="outline"><Play size={14} />{t('studio.run')}</Button>
        </div>
      ))}
    </>
  );
}

/** Scheduling a draft takes it out of the review. */
export function StudioScene({ step, wide }: SceneProps) {
  const t = useMocks();
  const gone = wide ? Number(step >= 2) : step;
  return (
    <div className={s.scene}>
      <Head icon={QuillWrite01Icon} title={t('studio.title')} />
      {wide && step === 1 ? <Writers /> : (
        <>
          <span className={s.blockHead}><b>{t('studio.review', { count: 4 - gone })}</b><Button tone="green">{t('studio.more')}</Button></span>
          <div className={wide ? s.columns : s.column}>
            {[0, 1, 2, 3].slice(gone).map((index) => <DraftCard key={index} index={index} cursor={index === gone ? Math.min(gone, 1) : undefined} />)}
          </div>
        </>
      )}
      {gone > 0 && <Toast key={gone} text={t('scheduledFor', { when: (t.raw('slots') as string[])[gone - 1] })} />}
    </div>
  );
}

const METRICS = {
  impressions: { Icon: ViewIcon, value: '2.7k', change: '+100%', axis: [750, 500, 250, 0], points: [180, 310, 240, 470, 340, 530, 690] },
  followers: { Icon: UserGroupIcon, value: '110', change: '+10', axis: [115, 110, 105, 100], points: [101, 102, 103, 105, 106, 108, 110] },
  engagements: { Icon: Heart, value: '137', change: '+100%', axis: [30, 20, 10, 0], points: [12, 18, 14, 24, 19, 23, 27] },
} as const;
type MetricId = keyof typeof METRICS;

function Chart({ metric }: { metric: MetricId }) {
  const { axis, points } = METRICS[metric];
  const [top, bottom] = [axis[0], axis[3]];
  const line = points.map((value, index) => `${index ? 'L' : 'M'}${index * 50} ${((top - value) / (top - bottom)) * 90}`).join(' ');
  return (
    <svg className={s.chart} viewBox="0 0 300 90" preserveAspectRatio="none">
      {axis.map((tick, index) => <line key={tick} x1="0" x2="300" y1={index * 30} y2={index * 30} />)}
      <path className={s.chartArea} d={`${line} V90 H0 Z`} />
      <path className={s.chartLine} d={line} pathLength={1} />
    </svg>
  );
}

function BigMetric({ id }: { id: MetricId }) {
  const t = useMocks();
  const { Icon, value, change, axis } = METRICS[id];
  return (
    <div className={`${s.metric} ${s.metricBig}`} data-metric={id}>
      <span className={s.metricHead}><Icon size={20} className={s.metricIcon} />{t(`analytics.${id}`)}<b>{value}</b><i>{change}</i></span>
      <span className={s.plot}><span className={s.axisY}>{axis.map((tick) => <i key={tick}>{tick}</i>)}</span><Chart metric={id} /></span>
      <span className={s.axisX}>{(t.raw('analytics.days') as string[]).map((day) => <i key={day}>{day}</i>)}</span>
    </div>
  );
}

/** The metric cards of the product: one is open, a click on a small one opens it. */
function MetricStack({ open, dim }: { open: MetricId; dim?: boolean }) {
  const t = useMocks();
  const small = (['followers', 'topPost', 'engagements', 'impressions'] as const).filter((id) => id !== open);
  return (
    <div className={s.metrics} data-dim={dim || undefined}>
      <BigMetric key={open} id={open} />
      {small.slice(0, 3).map((id) => {
        const Icon = id === 'topPost' ? Award05Icon : METRICS[id].Icon;
        return (
          <div key={id} className={s.metric} data-metric={id} data-cursor={id === 'followers' ? 0 : id === 'engagements' ? 1 : undefined}>
            <span className={s.metricHead}><Icon size={17} className={s.metricIcon} />{id !== 'topPost' && <i>{METRICS[id].change}</i>}</span>
            <span>{t(`analytics.${id}`)}</span>
            <b>{id === 'topPost' ? t('analytics.topViews') : METRICS[id].value}</b>
          </div>
        );
      })}
    </div>
  );
}

function BestPosts({ dim }: { dim?: boolean }) {
  const t = useMocks();
  return (
    <div className={s.block} data-dim={dim || undefined}>
      <b>{t('analytics.best')}</b>
      {(t.raw('analytics.posts') as string[]).map((text, index) => (
        <div key={text} className={`${s.postCard} ${s.best}`}><Avatar who="moon" /><div className={s.postBody}><Who who="moon" /><p>{text}</p><Stats values={index ? [2, 1, 11, 410] : [5, 2, 24, 580]} /></div></div>
      ))}
    </div>
  );
}

/** Four weeks of posting days; the numbers are strengths of the heat colour. */
const HEAT = [0, 2, 1, 3, 0, 2, 1, 1, 3, 2, 0, 1, 2, 3, 2, 1, 3, 2, 2, 3, 1, 3, 2, 3, 1, 3, 3, 2];
function Heat() {
  return <div className={s.heat}>{HEAT.map((level, index) => <i key={index} data-level={level} />)}</div>;
}

export function AnalyticsScene({ step, wide }: SceneProps) {
  const t = useMocks();
  const head = <Head icon={AirdropIcon} title={t('analytics.title')}><Example /><span className={s.trigger}>{t('analytics.period')}<ChevronDown size={14} /></span></Head>;
  if (!wide) return <div className={s.scene}>{head}<MetricStack open={step === 0 ? 'impressions' : step === 1 ? 'followers' : 'engagements'} /><BestPosts /></div>;
  return (
    <div className={s.scene}>
      {head}
      <div className={s.columns}>
        <MetricStack open="impressions" dim={step !== 0} />
        <div className={s.column}>
          <BestPosts dim={step !== 1} />
          <div className={s.block} data-dim={step !== 2 || undefined}><b>{t('analytics.calendar')}</b><Heat /></div>
        </div>
      </div>
    </div>
  );
}

const ChatIcon: Icon = (props) => <MessageCircle {...props} />;
const PANEL_ICONS: Icon[] = [TypewriterGlyph, ChatIcon, Home03Icon, QuillWrite01Icon, AirdropIcon, RssIcon, AtIcon];

export function ExtensionScene({ step }: SceneProps) {
  const t = useMocks();
  const { media: Media, gif: Gif, emoji: Emoji } = AI_ICONS;
  return (
    <div className={s.xApp}>
      <div className={s.xTimeline}>
        <span className={s.xTabs}><b>{t('x.following')}</b><span>{t('x.forYou')}</span></span>
        <Post id="lantern" />
        {step === 0 ? <Post id="seed" /> : (
          <div className={s.xReply}>
            <Avatar who="moon" />
            <div className={s.postBody}>
              <small className={s.replyingTo}>{t.rich('replyingTo', { handle: () => <em>{t('people.lantern.handle')}</em> })}</small>
              <div className={s.field}>{step === 1 ? <Arrives text={t('xReply')} wait={t('thinking')} /> : <p>{t('xReply')}</p>}</div>
              <span className={s.replyFoot}>
                <span className={`${s.tools} ${s.xTools}`}><i><Media size={18} /></i><i><Gif size={18} /></i><i><Emoji size={18} /></i></span>
                <span className={s.tools}><AiTools /></span>
                <Button tone="ink" press={step >= 2}>{t('replyButton')}{step >= 2 && <MousePointer2 size={22} className={s.pressPointer} />}</Button>
              </span>
            </div>
          </div>
        )}
      </div>
      <aside className={s.xPanel} data-dim={step > 0 || undefined}>
        <span className={s.panelNav}>
          {PANEL_ICONS.map((Icon, index) => <Icon key={index} size={17} className={index === 5 ? s.panelOn : undefined} />)}
          <BrainIcon size={17} className={s.panelEnd} /><small>{t('credits')}</small><Avatar who="moon" small />
        </span>
        <b className={s.panelTitle}>{t('feeds.title')}</b>
        <article className={s.postCard}><Post id="atlas" /><div className={s.panelReply}><Avatar who="moon" small /><span className={s.placeholder}>{t('replyPlaceholder')}</span></div></article>
        <article className={s.postCard}><Post id="pencil" /></article>
      </aside>
    </div>
  );
}

/* ---------- Small cards of the flow ---------- */

function MiniPost({ who, text, full }: { who: Person; text: string; full?: boolean }) {
  return <div className={s.miniPost}><Avatar who={who} small /><b>{useMocks()(`people.${who}.name`)}</b><p className={full ? s.miniFull : undefined}>{text}</p></div>;
}

export function MiniFeeds() {
  const t = useMocks();
  return <div className={s.mini}><MiniPost who="lantern" text={t('posts.lantern.text')} /><MiniPost who="seed" text={t('posts.seed.text')} /></div>;
}

export function MiniComposer() {
  const t = useMocks();
  return (
    <div className={s.mini}>
      <MiniPost who="moon" text={t('composerText')} full />
      <span className={s.miniFoot}><span className={s.tools}><AiTools /></span><Button tone="green">{t('post')}</Button></span>
    </div>
  );
}

export function MiniStudio() {
  const t = useMocks();
  return (
    <div className={s.mini}>
      <span className={s.miniTitle}>{t('studio.review', { count: 4 })}</span>
      {[0, 2].map((index) => (
        <div key={index} className={s.miniDraft}>
          <span className={s.cardHeader}><QuillWrite01Icon size={14} /><b>{t('studio.daily')}</b><span className={s.newTag}>{t('studio.new')}</span></span>
          <p>{(t.raw('studio.drafts') as string[])[index]}</p>
        </div>
      ))}
    </div>
  );
}

export function MiniAnalytics() {
  const t = useMocks();
  return (
    <div className={s.mini}>
      <span className={s.miniTitle}>{t('analytics.title')}<Example /></span>
      <div className={s.metric} data-metric="impressions"><span>{t('analytics.impressions')}</span><b>{METRICS.impressions.value}</b><Chart metric="impressions" /></div>
      <div className={s.metric} data-metric="followers"><span>{t('analytics.followers')}</span><b>{METRICS.followers.value}</b></div>
    </div>
  );
}

export function MiniAgents() {
  const t = useMocks();
  return (
    <div className={s.mini}>
      <p className={s.ask}>{t('agents.ask')}</p>
      <span className={s.toolCall}><BrandMark size={18} loading="lazy" />{t('agents.tool')}<Check size={14} /></span>
      <p>{t('agents.done')}</p>
    </div>
  );
}

/* ---------- The whole workspace, for the video card ---------- */

export function Workspace() {
  const t = useMocks();
  const nav: Array<[Icon, 'home' | 'queue' | 'analytics' | 'feeds' | 'mentions' | 'replies' | 'studio' | 'context', string?]> = [
    [Home03Icon, 'home'], [Appointment01Icon, 'queue'], [AirdropIcon, 'analytics'],
    [RssIcon, 'feeds', 'engage'], [AtIcon, 'mentions'], [ReplyIcon, 'replies'],
    [QuillWrite01Icon, 'studio', 'create'], [BrainIcon, 'context', 'settings'],
  ];
  return (
    <div className={s.workspace}>
      <aside className={s.sidebar}>
        <span className={s.sideLogo}><BrandMark size={26} loading="lazy" />PostMine</span>
        <span className={`${s.button} ${s.green} ${s.sideCreate}`}><TypewriterGlyph size={17} />{t('createPost')}</span>
        {nav.map(([Icon, key, group]) => (
          <span key={key} className={s.sideItem} data-on={key === 'home' || undefined} data-group={group ? t(`home.${group}` as 'home.engage') : undefined}>
            <Icon size={17} />{t(`home.nav.${key}`)}
          </span>
        ))}
      </aside>
      <div className={s.home}>
        <span>{t('home.title')}</span>
        <span className={s.muted}>{t('home.sub')}</span>
        <div className={s.homeGrid}>
          <section>
            <h4>{t('home.steps')}</h4>
            <div className={s.stepList}>
              {(t.raw('home.stepList') as string[]).map((item, index) => <span key={item} data-done={index < 2 || undefined}><i>{index < 2 && <Check size={11} />}</i>{item}<b>+50</b><ChevronDown size={15} /></span>)}
            </div>
          </section>
          <section><h4>{t('home.analytics')}<Example /></h4><MetricStack open="impressions" /></section>
          <section className={s.homeSignals}>
            <h4>{t('home.signals')}</h4>
            <div className={s.columns}>
              <PostCard id="lantern" header={<><MessageCircle size={14} /><b>{t('repliedToYou')}</b></>} state="empty" />
              <PostCard id="seed" header={<><RssIcon size={14} /><b>{t('niche')}</b></>} state="empty" />
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
