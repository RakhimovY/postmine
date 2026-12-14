'use client';

import { isSelfHostOriginPair } from '@/lib/csp';
import { useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { useBusyPress } from '@/components/ui/use-busy-press';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useProducts } from '@/components/context/products/product-model';
import { Popover } from '@/components/ui/popover';
import { CheckmarkCircle02Icon } from '@/components/ui/checkmark-circle-02-icon';
import { Award02Icon } from '@/components/ui/award-02-icon';
import { Idea01Icon } from '@/components/ui/idea-01-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { Target01Icon } from '@/components/ui/target-01-icon';
import { Users } from 'lucide-react';
import { ProductLogo } from '@/components/context/products/product-row';
import { useComposerIdentity } from '../composer/composer-surface';
import { useOpenProductsContext } from '@/components/context/products/open-products-context';
import styles from './post-studio.module.css';
import { Skeleton } from '@/components/ui/skeleton';
import { WRITER_COLOR_KEYS, WRITER_COLORS, WRITER_ICON_KEYS, WriterIcon, type WriterColorKey, type WriterIconKey } from '@/components/ui/writer-icons';
import { fetchKeywords, suggestKeywords, WriterRequestError } from './writers-store';
import { notify } from '@/lib/toast';
import type { StudioAuthorInput, StudioAuthorStatus } from '@/lib/post-studio/contract';
import { AuthorsPicker } from './authors-picker';

export type AboutKind = 'profile' | 'product' | 'topic' | 'authors';
/** A picked author: the X user id, handle, name and avatar, with the status a run gave it (server-owned, read only here). */
export type WriterAuthor = StudioAuthorInput & { status?: StudioAuthorStatus };
export type Shape = 'liked' | 'popular' | 'free';
export type PostsPerRun = 3 | 6 | 9;
export type Schedule = 'onDemand' | 'daily' | 'weekly';
export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export type WriterSettings = {
  name: string;
   
  icon: WriterIconKey;
   
  color: WriterColorKey;
  aboutKind: AboutKind;
  /** The product name for `product`, the topic text for `topic`; unused for `profile` and `authors`. */
  aboutValue: string;
  /** The X authors of an `authors` writer (1-5). */
  authors: WriterAuthor[];
  shape: Shape;
  /** Keywords for `popular` (what works in a niche), comma separated. */
  keywords: string;
  postsPerRun: PostsPerRun;
  schedule: Schedule;
  weekday: Weekday;
  time: string;
  timezone: string;
};

export const CREDITS_PER_POST = 3;
/** A topic writer needs this many characters before it can be created. */
export const TOPIC_MIN = 50;
const ABOUTS: readonly AboutKind[] = ['profile', 'product', 'topic', 'authors'];
const SHAPES: readonly Shape[] = ['liked', 'popular', 'free'];
const POST_COUNTS: readonly PostsPerRun[] = [3, 6, 9];
const SCHEDULES: readonly Schedule[] = ['onDemand', 'daily', 'weekly'];
const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const TIMEZONES: readonly string[] = ['Asia/Almaty', 'UTC', 'Europe/London', 'America/New_York'];
export const DEFAULTS: WriterSettings = {
  name: '', icon: 'award', color: 'neutral', aboutKind: 'profile', aboutValue: '', authors: [], shape: 'liked', keywords: '',
  postsPerRun: 3, schedule: 'onDemand', weekday: 'mon', time: '09:00', timezone: 'Asia/Almaty',
};

 
const ICON_BY_COMBINATION: Record<AboutKind, Record<Shape, WriterIconKey>> = {
  profile: { liked: 'award', popular: 'megaphone', free: 'idea' },
  product: { liked: 'package', popular: 'target', free: 'rocket' },
  topic: { liked: 'book', popular: 'globe', free: 'quill' },
  authors: { liked: 'compass', popular: 'star', free: 'mic' },
};
export function writerIconFor(aboutKind: AboutKind, shape: Shape): WriterIconKey {
  return ICON_BY_COMBINATION[aboutKind][shape];
}

/** The square icon button left of the name: a popover grid of the pool; the chosen icon has the accent border. */
function IconPicker({ value, color, onChange, onColorChange }: {
  value: WriterIconKey; color: WriterColorKey; onChange: (icon: WriterIconKey) => void; onColorChange: (color: WriterColorKey) => void;
}) {
  const t = useTranslations('dashboard.postStudio.create');
  const [open, setOpen] = useState(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger render={<Button variant="outline" iconOnly aria-label={t('iconLabel')} className={styles.iconTrigger} />}>
        <WriterIcon name={value} color={color} size={18} />
      </Popover.Trigger>
      <Popover.Panel side="bottom" align="start" sideOffset={8} collisionPadding={8} aria-label={t('iconLabel')}>
        <div className={styles.iconPanel}>
          <div className={styles.iconGrid}>
            {WRITER_ICON_KEYS.map((key) => (
              <Button key={key} variant="icon" size="S" iconOnly aria-label={key} aria-pressed={value === key} className={styles.iconCell} onClick={() => { onChange(key); setOpen(false); }}>
                <WriterIcon name={key} color={color} size={18} />
              </Button>
            ))}
          </div>
          <div className={styles.colorRow}>
            {WRITER_COLOR_KEYS.map((key) => (
              <Button key={key} variant="icon" size="S" iconOnly aria-label={key} aria-pressed={color === key} className={styles.colorCell} onClick={() => onColorChange(key)}>
                <span className={styles.colorDot} style={{ background: WRITER_COLORS[key] }} />
              </Button>
            ))}
          </div>
        </div>
      </Popover.Panel>
    </Popover.Root>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
    </div>
  );
}

/** The main product (the one flagged main, or the only one): the rule the Context page uses. */
export function useMainProduct() {
  const products = useProducts();
  return products.find((product) => product.main) ?? (products.length === 1 ? products[0] : undefined);
}

/** The leading visual of an About tile (24px): the account avatar, the main product's logo, the topic glyph or the authors glyph. */
export function AboutLead({ kind, productLogo }: { kind: AboutKind; productLogo: string | null }) {
  const identity = useComposerIdentity();
  if (kind === 'product') return <ProductLogo src={productLogo} className={styles.leadSquare} />;
  if (kind === 'topic') return <span className={styles.lead}><Idea01Icon size={24} /></span>;
  if (kind === 'authors') return <span className={styles.lead}><Users size={24} aria-hidden="true" /></span>;
  return identity?.avatarUrl
    ? <img src={identity.avatarUrl} alt="" className={`${styles.lead} ${styles.leadAvatar}`} />
    : <span className={`${styles.lead} ${styles.leadAvatar}`}>{identity?.initials}</span>;
}

/** The leading visual of a shape tile (24px): one glyph per shape. */
function ShapeLead({ shape }: { shape: Shape }) {
  const Icon = shape === 'liked' ? Award02Icon : shape === 'popular' ? Target01Icon : QuillWrite01Icon;
  return <span className={styles.lead}><Icon size={24} /></span>;
}

/** The one choice tile (the shared `.btn-option`): an optional leading visual, the copy, and a check badge when chosen. An unavailable
 * tile (aria-disabled) does not select; a click explains why in a toast with an action to the Context page. */
export function OptionTile({ pressed, unavailable = false, badge = false, lead = null, onClick, children, ...rest }: {
  pressed: boolean;
  unavailable?: boolean;
  badge?: boolean;
  lead?: ReactNode;
  onClick: () => void;
  children: ReactNode;
  role?: 'radio';
  'aria-checked'?: boolean;
  tabIndex?: number;
}) {
  const t = useTranslations('dashboard.postStudio.create');
  const openContext = useOpenProductsContext();
  const body = lead ? <span className={styles.tileRow}>{lead}<span className={styles.tileCopy}>{children}</span></span> : children;
  return (
    <Button variant="optionCompact" aria-pressed={pressed} aria-disabled={unavailable || undefined}
      onClick={() => (unavailable ? notify({ type: 'info', title: t('noProduct'), action: { label: t('openContext'), onClick: openContext } }) : onClick())} {...rest}>
      {body}
      {badge && pressed ? <span className={styles.tileCheck}><CheckmarkCircle02Icon size={16} /></span> : null}
    </Button>
  );
}

/** A choice card: the leading visual and the title on one row, the description in an inner box that stretches to the row height. */
function OptionCard({ pressed, title, text, lead, unavailable, onClick }: {
  pressed: boolean; title: string; text: string; lead?: ReactNode; unavailable?: boolean; onClick: () => void;
}) {
  return (
    <OptionTile pressed={pressed} unavailable={unavailable} badge onClick={onClick}>
      <span className={styles.tileRow}>{lead}<span className={styles.optionTitle}>{title}</span></span>
      <span className={styles.optionBox}>{text}</span>
    </OptionTile>
  );
}



export function WriterFormModal({ initial, prefill, contextAuthors = null, focusKeywords = false, zone, onClose, onSave }: {
  initial: WriterSettings | null;
  prefill?: Partial<WriterSettings>;
  /** Create only: the Context creators, when their read has returned. They fill the Authors picker if it is still empty. */
  contextAuthors?: WriterAuthor[] | null;
  focusKeywords?: boolean;
  /** The account's Post Studio zone: a new writer's time zone. */
  zone: string;
  onClose: () => void;
  onSave: (settings: WriterSettings) => Promise<unknown>;
}) {
  const t = useTranslations('dashboard.postStudio.create');
  const mainProduct = useMainProduct();
  const mainName = mainProduct ? (mainProduct.name ?? mainProduct.host) : '';
  const [settings, setSettings] = useState<WriterSettings>(() => {
    const start = { ...DEFAULTS, timezone: zone, ...prefill };
    return initial ?? { ...start, icon: writerIconFor(start.aboutKind, start.shape) };
  });
  // A slow Context read never holds the form: its creators land in an empty picker only, so a pick made meanwhile wins.
  // Adjusted during render (the new read is seen once), not in an effect.
  const [seenContext, setSeenContext] = useState<WriterAuthor[] | null>(null);
  if (contextAuthors !== seenContext) {
    setSeenContext(contextAuthors);
    if (contextAuthors && !initial && settings.authors.length === 0) setSettings({ ...settings, authors: contextAuthors });
  }
   
  const [iconPicked, setIconPicked] = useState(false);
  // Keywords follow About and Shape until the user types in the field; an edited writer, or a preset that brought keywords, keeps them.
  const [keywordsEdited, setKeywordsEdited] = useState(initial !== null || prefill?.keywords !== undefined);
  const [suggesting, setSuggesting] = useState(false);
  const topicLength = settings.aboutValue.trim().length;
  const update = (patch: Partial<WriterSettings>) => setSettings((current) => {
    const next = { ...current, ...patch };
    if (!iconPicked && ('aboutKind' in patch || 'shape' in patch)) next.icon = writerIconFor(next.aboutKind, next.shape);
    return next;
  });
  // A profile or product writer on Niche hits starts from the keywords of its About. The answer applies only while that About and
  // Shape are still selected and the field is still empty, so a late answer never overwrites a newer choice.
  const fillKeywords = (about: 'profile' | 'product') => {
    setSuggesting(true);
    fetchKeywords(about).then((keywords) => {
      setSettings((current) => (current.aboutKind === about && current.shape === 'popular' && current.keywords === ''
        ? { ...current, keywords: keywords.join(', ') } : current));
    }, () => notify({ type: 'error', title: t('keywordsFailed') })).finally(() => setSuggesting(false));
  };
   
  const suggest = () => {
    setSuggesting(true);
    suggestKeywords(settings.aboutValue.trim()).then((keywords) => {
      setKeywordsEdited(true);
      setSettings((current) => (current.aboutKind === 'topic' && current.shape === 'popular' ? { ...current, keywords: keywords.join(', ') } : current));
    }, (error: unknown) => notify({
      type: 'error',
      title: error instanceof WriterRequestError && error.code === 'rate_limited' ? t('suggestLimited') : t('keywordsFailed'),
    })).finally(() => setSuggesting(false));
  };
  const choose = (patch: Partial<WriterSettings>) => {
    const next = { ...settings, ...patch };
    if ((next.aboutKind === 'profile' || next.aboutKind === 'product') && next.shape === 'popular' && !keywordsEdited) {
      update({ ...patch, keywords: '' });
      fillKeywords(next.aboutKind);
    } else update(patch);
  };
  // An Authors writer has no shape (the engine stores the default), so its shape never blocks a save.
   
  const save = useBusyPress(() => onSave(settings));
  const valid = settings.name.trim() !== ''
    && (settings.aboutKind !== 'topic' || topicLength >= TOPIC_MIN)
    && (settings.aboutKind !== 'authors' || settings.authors.length > 0)
    && (settings.aboutKind === 'authors' || settings.shape !== 'popular' || settings.keywords.trim() !== '');
  const zones = TIMEZONES.includes(settings.timezone) ? TIMEZONES : [settings.timezone, ...TIMEZONES];

  return (
    <Modal
      open
      title={initial ? t('editTitle') : t('title')}
      onClose={onClose}
      size="lg"
      footer={<>
        <Button variant="ghostDanger" onClick={onClose}>{t('cancel')}</Button>
        <Button variant="cta" disabled={!valid} loading={save.busy} onClick={save.press}>{initial ? t('save') : t('create')}</Button>
      </>}
    >
      <div className={styles.form}>
        <Field label={t('name')}>
          <div className={styles.nameRow}>
            <IconPicker value={settings.icon} color={settings.color} onChange={(icon) => { setIconPicked(true); update({ icon }); }} onColorChange={(color) => update({ color })} />
            <Input value={settings.name} placeholder={t('namePlaceholder')} aria-label={t('name')} onChange={(event) => update({ name: event.target.value })} />
          </div>
        </Field>

        <Field label={t('about.label')}>
          <div className={styles.aboutOptions}>
            {ABOUTS.map((kind) => (
              <OptionCard key={kind} pressed={settings.aboutKind === kind} title={t(`about.${kind}`)} text={t(`about.${kind}Text`)}
                lead={<AboutLead kind={kind} productLogo={mainProduct?.logoUrl ?? null} />} unavailable={kind === 'product' && !mainProduct}
                onClick={() => choose({ aboutKind: kind, aboutValue: kind === 'product' ? mainName : '' })} />
            ))}
          </div>
          {settings.aboutKind === 'topic' ? (
            <>
              <Textarea value={settings.aboutValue} placeholder={t('about.topicPlaceholder')} aria-label={t('about.topicLabel')}
                onChange={(event) => update({ aboutValue: event.target.value })} />
              <span className={styles.topicCount}>{t('about.topicCount', { count: topicLength, min: TOPIC_MIN })}</span>
            </>
          ) : null}
          {settings.aboutKind === 'authors' ? (
            <AuthorsPicker authors={settings.authors} onChange={(authors) => update({ authors })} />
          ) : null}
        </Field>

        {settings.aboutKind === 'authors' ? null : <Field label={t('shape.label')}>
          <div className={styles.options}>
            {SHAPES.map((shape) => (
              <OptionCard key={shape} pressed={settings.shape === shape} title={t(`shape.${shape}`)} text={t(`shape.${shape}Text`)}
                lead={<ShapeLead shape={shape} />} onClick={() => choose({ shape })} />
            ))}
          </div>
          {settings.shape === 'popular' ? (
            <div className={styles.suggestWrap}>
              {suggesting ? <Skeleton className={styles.suggestSkeleton} /> : (
                <Input value={settings.keywords} placeholder={t('shape.keywordsPlaceholder')} aria-label={t('shape.keywordsLabel')} autoFocus={focusKeywords}
                  onChange={(event) => { setKeywordsEdited(true); update({ keywords: event.target.value }); }} />
              )}
              {settings.aboutKind === 'topic' && !suggesting ? (
                <Button className={styles.suggestButton} variant="accentOutline" size="S" disabled={topicLength < TOPIC_MIN} onClick={suggest}>{t('suggest')}</Button>
              ) : null}
            </div>
          ) : null}
        </Field>}

        <Field label={t('posts.label')}>
          <div className={styles.tiles}>
            {POST_COUNTS.map((count) => (
              <OptionTile key={count} pressed={settings.postsPerRun === count} onClick={() => update({ postsPerRun: count })}>
                <span className={styles.tile}>
                  <span className={styles.tileTitle}>{count}</span>
                  {!isSelfHostOriginPair() && <span className={styles.tileText}>{t('posts.credits', { credits: count * CREDITS_PER_POST })}</span>}
                </span>
              </OptionTile>
            ))}
          </div>
        </Field>

        <Field label={t('when.label')}>
          <div className={styles.tiles}>
            {SCHEDULES.map((schedule) => (
              <OptionTile key={schedule} pressed={settings.schedule === schedule} onClick={() => update({ schedule })}>
                <span className={styles.tile}>
                  <span className={styles.tileTitle}>{t(`when.${schedule}`)}</span>
                </span>
              </OptionTile>
            ))}
          </div>
          {settings.schedule === 'onDemand' ? null : (
            <div className={styles.scheduleRow} data-columns={settings.schedule === 'weekly' ? '3' : '2'}>
              {settings.schedule === 'weekly' ? (
                <select className="select" aria-label={t('when.dayLabel')} value={settings.weekday} onChange={(event) => update({ weekday: event.target.value as Weekday })}>
                  {WEEKDAYS.map((day) => <option key={day} value={day}>{t(`days.${day}`)}</option>)}
                </select>
              ) : null}
              <Input type="time" value={settings.time} aria-label={t('when.timeLabel')} onChange={(event) => update({ time: event.target.value })} />
              <select className="select" aria-label={t('when.timezoneLabel')} value={settings.timezone} onChange={(event) => update({ timezone: event.target.value })}>
                {zones.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            </div>
          )}
        </Field>
      </div>
    </Modal>
  );
}
