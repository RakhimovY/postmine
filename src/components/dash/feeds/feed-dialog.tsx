'use client';

/**
 * ONE New/Edit feed form on the shared responsive Modal. Presets fill the editable name and
 * keywords; saved changes keep the serialized list path. A refused action retains the form.
 */

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { UserRoundCheck, UsersRound, MessageCircle } from 'lucide-react';

import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { ColumnTabs } from '@/components/ui/column-tabs';
import { PresetChip } from '@/components/ui/preset-chip';
import { notify } from '@/lib/toast';
import type { Feed, FeedPatchBody, FeedPresetOption, NewFeedBody } from './feeds-api';
import { FEED_NAME_MAX, codePointLength, keywordsValid, nameValid, withDraft, xListIdFrom, type FeedProductOption } from './feed-format';
import { FeedKeywordAdd, FeedKeywordChips } from './feed-keyword-add';
import styles from './feeds.module.css';

export type FeedDialogTab = 'topics' | 'people' | 'xlist';

/** Actions report failure through their owning toast path and leave this form open. */
export type FeedDialogResult = { ok: boolean };

type PeopleChoice = 'followers' | 'following' | 'engaged';

const PEOPLE_ROWS: ReadonlyArray<{ source: PeopleChoice; label: 'followers' | 'following' | 'repliers'; icon: typeof UsersRound }> = [
  { source: 'followers', label: 'followers', icon: UsersRound },
  { source: 'following', label: 'following', icon: UserRoundCheck },
  { source: 'engaged', label: 'repliers', icon: MessageCircle },
];


function KeywordInput({
  keywords,
  onChange,
  draft,
  onDraftChange,
  disabled,
}: {
  keywords: string[];
  onChange: (next: string[]) => void;
  draft: string;
  onDraftChange: (next: string) => void;
  disabled?: boolean;
}) {
  const t = useTranslations('dashboard.feeds.dialog');

  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{t('keywords')}</span>
      <FeedKeywordChips keywords={keywords} disabled={disabled} removeLabel={(keyword) => t('removeKeyword', { keyword })}
        onRemove={(keyword) => onChange(keywords.filter((item) => item !== keyword))} />
      <FeedKeywordAdd keywords={keywords} draft={draft} onDraftChange={onDraftChange} onChange={onChange} disabled={disabled} label={t('keywords')} />
      <p className={styles.fieldHint}>{t('keywordHelper')}</p>
    </div>
  );
}

function NameInput({ value, onChange, disabled, placeholder }: { value: string; onChange: (next: string) => void; disabled?: boolean; placeholder?: string }) {
  const t = useTranslations('dashboard.feeds.dialog');
  const id = useId();
  const tooLong = codePointLength(value.trim()) > FEED_NAME_MAX;
  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.fieldLabel}>{t('name')}</label>
      <input
        id={id}
        className={styles.textField}
        value={value}
        placeholder={placeholder ?? t('namePlaceholder')}
        disabled={disabled}
        aria-invalid={tooLong || undefined}
        onChange={(event) => {
          const next = event.target.value;
          if (!tooLong && codePointLength(next.trim()) > FEED_NAME_MAX) notify({ type: 'error', title: t('nameTooLong') });
          onChange(next);
        }}
      />
    </div>
  );
}


type FeedDialogProps = { open: boolean; onClose: () => void } & (
  | { mode: 'create'; initialTab: FeedDialogTab; initialCustomTopic?: { name: string; keywords: string[]; productId?: string }; presets: FeedPresetOption[]; products?: FeedProductOption[]; onCreate: (bodies: NewFeedBody[]) => Promise<FeedDialogResult> }
  | { mode: 'edit'; feed: Feed; locked: boolean; reconcileFailed: boolean; onReconcile: () => Promise<void>; onSave: (patch: FeedPatchBody) => Promise<FeedDialogResult>; onDelete: () => Promise<FeedDialogResult> }
);

export function FeedDialog(props: FeedDialogProps) {
  const { open, onClose } = props;
  const feed = props.mode === 'edit' ? props.feed : null;
  const locked = props.mode === 'edit' && props.locked;
  const products = props.mode === 'create' ? props.products ?? [] : [];
  const t = useTranslations('dashboard.feeds.dialog');
  const tFeeds = useTranslations('dashboard.feeds');
  const [tab, setTab] = useState<FeedDialogTab>(props.mode === 'create' ? props.initialTab : props.feed.kind === 'topic' ? 'topics' : props.feed.peopleSource === 'x_list' ? 'xlist' : 'people');
  const [name, setName] = useState(() => feed?.name ?? (props.mode === 'create' ? props.initialCustomTopic?.name : undefined) ?? '');
  const [keywords, setKeywords] = useState<string[]>(() => feed?.keywords ?? (props.mode === 'create' ? props.initialCustomTopic?.keywords : undefined) ?? []);
  const [draft, setDraft] = useState('');
  const [people, setPeople] = useState<PeopleChoice | null>(null);
  const [listInput, setListInput] = useState('');
  const [listName, setListName] = useState('');
  const [busy, setBusy] = useState<'save' | 'delete' | 'reconcile' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const panelId = useId();


  const custom = withDraft(keywords, draft);
  const [presetSlug, setPresetSlug] = useState<string | null>(null);
  const [productId, setProductId] = useState<string | null>(() => (props.mode === 'create' ? props.initialCustomTopic?.productId ?? null : null));
  const customValid = nameValid(name) && keywordsValid(custom);
  const listId = xListIdFrom(listInput);
  const listInvalid = listInput.trim() !== '' && listId === null;

  let bodies: NewFeedBody[] = [];
  if (tab === 'topics') {
    if (customValid) bodies = [{ kind: 'topic', name: name.trim(), keywords: custom, ...(productId ? { productId } : {}) }];
  } else if (tab === 'people') {
    const row = PEOPLE_ROWS.find((item) => item.source === people);
    if (row) bodies = [{ kind: 'people', name: t(row.label), source: row.source }];
  } else if (listId && nameValid(listName)) {
    bodies = [{ kind: 'people', name: listName.trim(), source: 'x_list', xListId: listId }];
  }

  const patch: FeedPatchBody = {};
  if (feed) {
    if (name.trim() !== feed.name) patch.name = name.trim();
    if (feed.kind === 'topic' && custom.join('\n') !== feed.keywords.join('\n')) patch.keywords = custom;
  }
  const valid = feed ? nameValid(name) && (feed.kind !== 'topic' || keywordsValid(custom)) : bodies.length > 0;
  const submit = async () => {
    if (!valid || busy || locked || confirming) return;
    if (props.mode === 'edit' && Object.keys(patch).length === 0) { onClose(); return; }
    setBusy('save');
    await (props.mode === 'edit' ? props.onSave(patch) : props.onCreate(bodies));
    setBusy(null);
  };
  const remove = async () => {
    if (props.mode !== 'edit' || busy || locked) return;
    setBusy('delete');
    const result = await props.onDelete();
    setBusy(null);
    if (result.ok) setConfirming(false);
  };
  const retry = async () => {
    if (props.mode !== 'edit' || !props.reconcileFailed || busy) return;
    setBusy('reconcile');
    try {
      await props.onReconcile();
    } finally {
      setBusy(null);
    }
  };

  const tabs: ReadonlyArray<{ id: FeedDialogTab; label: string }> = [
    { id: 'topics', label: t('tabTopics') },
    { id: 'people', label: t('tabPeople') },
    { id: 'xlist', label: t('tabXList') },
  ];

  return (
    <Modal
      open={open}
      title={t(feed ? 'editTitle' : 'newTitle')}
      onClose={() => { if (!busy && !locked) onClose(); }}
      closeLabel={t('close')}
      size="sm"
      footer={(
        <div className={styles.dialogFoot} data-split={feed ? true : undefined}>
          {feed ? confirming ? <span className={styles.confirmRow}>
            <span className={styles.confirmText}>{t('deleteConfirm')}</span>
            <Button variant="ghost" size="S" disabled={locked || !!busy} onClick={() => setConfirming(false)}><span>{t('deleteCancel')}</span></Button>
            <Button variant="danger" size="S" disabled={locked || !!busy} loading={busy === 'delete'} onClick={() => void remove()}><span>{t('deleteYes')}</span></Button>
          </span> : <Button variant="danger" size="S" disabled={locked || !!busy} onClick={() => setConfirming(true)}><span>{t('delete')}</span></Button> : null}
          <Button size="S" disabled={!valid || locked || !!busy || confirming} loading={busy === 'save'} onClick={() => void submit()}>
            <span>{feed ? t('save') : t('create')}</span>
          </Button>
        </div>
      )}
    >
      <div className={styles.dialogBody}>
      {!feed ? <ColumnTabs<FeedDialogTab> ariaLabel={t('tabsLabel')} value={tab} onChange={setTab} disabled={!!busy}
        tabs={tabs.map((item) => ({ id: item.id, label: item.label, controls: panelId }))} /> : null}
      <div id={panelId} role={feed ? undefined : 'tabpanel'} className={styles.dialogPanel}>
        {tab === 'topics' && products.length > 0 ? <div className={styles.field}>
          <span className={styles.fieldLabel}>{t('yourProducts')}</span>
          <div className={styles.presetGrid}>
            {products.map((product) => {
              const selected = productId === product.id;
              return (
                <PresetChip
                  key={product.id}
                  label={product.name}
                  selected={selected}
                  tooltip={product.keywords.join(', ')}
                  disabled={!!busy}
                  onClick={() => {
                    setProductId(selected ? null : product.id);
                    setPresetSlug(null);
                    setName(selected ? '' : product.name);
                    setKeywords(selected ? [] : [...product.keywords]);
                    setDraft('');
                  }}
                />
              );
            })}
          </div>
        </div> : null}
        {props.mode === 'create' && tab === 'topics' ? <div className={styles.field}>
              <span className={styles.fieldLabel}>{t('presets')}</span>
              <div className={styles.presetGrid}>
                {props.presets.map((preset) => {
                  const selected = presetSlug === preset.slug;
                  return (
                    <PresetChip
                      key={preset.slug}
                      label={preset.name}
                      selected={selected}
                      tooltip={preset.keywords.join(', ')}
                      disabled={!!busy}
                      onClick={() => {
                        setPresetSlug(selected ? null : preset.slug);
                        setProductId(null);
                        setName(selected ? '' : preset.name);
                        setKeywords(selected ? [] : [...preset.keywords]);
                        setDraft('');
                      }}
                    />
                  );
                })}
              </div>
            </div> : null}
        {feed || tab !== 'people' ? <NameInput value={tab === 'xlist' && !feed ? listName : name} onChange={tab === 'xlist' && !feed ? setListName : setName} disabled={locked || !!busy} placeholder={tab === 'xlist' && !feed ? t('xListNamePlaceholder') : undefined} /> : null}
        {tab === 'topics' ? <KeywordInput keywords={keywords} onChange={setKeywords} draft={draft} onDraftChange={setDraft} disabled={locked || !!busy} /> : null}
        {tab === 'people' && !feed ? (
          <div className={styles.field}>
            <span className={styles.sectionLabel}>{t('automatic')}</span>
            <div className={styles.peopleRows} role="radiogroup" aria-label={t('automatic')}>
              {PEOPLE_ROWS.map((row) => {
                const Icon = row.icon;
                return (
                  <button
                    key={row.source}
                    type="button"
                    role="radio"
                    aria-checked={people === row.source}
                    className={styles.peopleRow}
                    onClick={() => setPeople(row.source)}
                  >
                    <span className={styles.peopleIcon} aria-hidden="true"><Icon size={16} /></span>
                    <span>{t(row.label)}</span>
                  </button>
                );
              })}
            </div>
            <p className={styles.fieldHint}>{t('peopleHint')}</p>
          </div>
        ) : null}
        {tab === 'xlist' && !feed ? (
          <div className={styles.field}>
            <label htmlFor={`${panelId}-list`} className={styles.fieldLabel}>{t('xList')}</label>
            <input
              id={`${panelId}-list`}
              className={styles.textField}
              value={listInput}
              placeholder={t('xListPlaceholder')}
              aria-invalid={listInvalid || undefined}
              onChange={(event) => {
                const next = event.target.value;
                if (!listInvalid && next.trim() && xListIdFrom(next) === null) notify({ type: 'error', title: tFeeds('xListInvalid') });
                setListInput(next);
              }}
            />
            <p className={styles.fieldHint}>{t('xListHint')}</p>
          </div>
        ) : null}
      </div>
      {props.mode === 'edit' && (props.reconcileFailed || busy === 'reconcile') ? (
        <Button variant="secondary" size="S" disabled={!!busy} loading={busy === 'reconcile'} onClick={() => void retry()}>
          <span>{tFeeds('retry')}</span>
        </Button>
      ) : null}
      </div>
    </Modal>
  );
}

