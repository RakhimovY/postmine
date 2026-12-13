'use client';

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { Search, X } from 'lucide-react';
import type { Creator, CreatorProfile } from '@/lib/onboarding/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MOBILE_QUERY } from '@/components/ui/modal';
import { TruncatedText } from '@/components/ui/truncated-text';
import { Spinner } from '@/components/ui/spinner';
import { ProfileAvatar } from '@/components/dash/account/profile-avatar';
import { safeAvatarUrl } from '@/lib/x-circle/fxtwitter';
import { notify } from '@/lib/toast';
import { onboardingRequest } from './use-onboarding-flow';
import styles from './onboarding.module.css';

// Phone is the one breakpoint (MOBILE_QUERY, the same string as the CSS 639 block). The search button is an icon on phone.
const subscribePhone = (notify: () => void) => {
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const readPhone = () => window.matchMedia(MOBILE_QUERY).matches;
const readServerPhone = () => false;

type CreatorIdentityFields = Pick<CreatorProfile, 'name' | 'handle' | 'avatarUrl'>;
/** A slot's creator; `warning` is an optional mark drawn beside its identity (the Authors picker's status). */
type SlotCreator = CreatorIdentityFields & Pick<CreatorProfile, 'id'> & { warning?: ReactNode };
/** How long the first click on a remove X stays armed; a second click inside this window removes. */
const REMOVE_CONFIRM_MS = 4000;
const identitySegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** The same attributed identity used in DNA, suggestions, slots and Context. */
export function CreatorIdentity({ creator }: { creator: CreatorIdentityFields }) {
  const name = creator.name.trim();
  const handle = creator.handle.trim().replace(/^@/, '');
  const handleLabel = `@${handle}`;
  const source = name || handle;
  const initial = (identitySegmenter
    ? identitySegmenter.segment(source)[Symbol.iterator]().next().value?.segment
    : source[Symbol.iterator]().next().value) ?? '';
  const avatarUrl = safeAvatarUrl(creator.avatarUrl) || null;
  const handleOnly = !name || name.replace(/^@/, '').toLowerCase() === handle.toLowerCase();
  return <>
    <span aria-hidden="true" style={{ display: 'contents' }}>
      <ProfileAvatar key={avatarUrl} avatarUrl={avatarUrl} fallback={initial.toUpperCase()} className={styles.avatar} />
    </span>
    {/* The full name and handle on hover: a slot truncates a long name, so the label carries the whole of it. */}
    <span className={styles.creatorLabel} title={handleOnly ? handleLabel : `${name} ${handleLabel}`}><TruncatedText as="strong" text={handleOnly ? handleLabel : name}>{handleOnly ? handleLabel : name}</TruncatedText>{!handleOnly ? <TruncatedText as="small" text={handleLabel}>{handleLabel}</TruncatedText> : null}</span>
  </>;
}

export function CreatorChip({ creator, onRemove, disabled = false }: { creator: SlotCreator; onRemove?: (id: string) => void; disabled?: boolean }) {
  const t = useTranslations('onboarding');
  return <div className={styles.selected}><CreatorIdentity creator={creator} />{creator.warning}{onRemove ? <Button type="button" variant="ghost" className={styles.remove} disabled={disabled} aria-label={t('remove', { handle: creator.handle })} onClick={() => onRemove(creator.id)}><X aria-hidden="true" /></Button> : null}</div>;
}



export function CreatorSlots({ selected, onRemove, disabled = false, onEmptyClick, emptyLabel, max = 3, density }: { selected: SlotCreator[]; onRemove?: (id: string) => void; disabled?: boolean; onEmptyClick?: () => void; emptyLabel?: string; max?: number; density?: 'compact' }) {
  const t = useTranslations('onboarding');
  return <div className={density ? `${styles.selectedGrid} ${styles.compactSlots}` : styles.selectedGrid}>{Array.from({ length: max }, (_, index) => selected[index]
    ? <CreatorChip key={selected[index].id} creator={selected[index]} onRemove={onRemove} disabled={disabled} />
    : <div key={`empty-${index}`} className={styles.emptyVoice} role={onEmptyClick ? 'button' : undefined} tabIndex={onEmptyClick ? 0 : undefined} onClick={onEmptyClick}
      aria-label={onEmptyClick ? (emptyLabel ?? t('searchToAdd')) : undefined}
      onKeyDown={onEmptyClick ? (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onEmptyClick(); } } : undefined}>{t('searchToAdd')}</div>)}</div>;
}

type SearchProps = {
  candidates: Creator[]; selected: Array<Pick<CreatorProfile, 'id'>>; loading: boolean; disabled: boolean;
  onChoose: (creator: Creator) => void; onInteract?: (interacting: boolean) => void; projectId?: string; max?: number; density?: 'compact';
  /** The search field, when the caller focuses it (an empty slot of the picker does). Default: the panel's own. */
  inputRef?: RefObject<HTMLInputElement | null>;
};

/** Search combobox and suggestions: the one add surface for onboarding step 3, Context and the Authors picker (`max` slots). */
export function CreatorSearchPanel({ candidates, selected, loading, disabled, onChoose, onInteract = () => {}, projectId, max = 3, density, inputRef }: SearchProps) {
  const t = useTranslations('onboarding');
  const listId = useId();
  const [query, setQuery] = useState('');
  const queryRef = useRef('');
  const requestId = useRef(0);
  const [results, setResults] = useState<Creator[]>([]);
  const [searching, setSearching] = useState(false);
  const [debouncing, setDebouncing] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [searchFailed, setSearchFailed] = useState(false);
  const failedEpisode = useRef(false);
  const selectedRef = useRef(selected);
  const ownInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? ownInput;
  const phone = useSyncExternalStore(subscribePhone, readPhone, readServerPhone);
  const timer = useRef<number | undefined>(undefined);
  const full = selected.length >= max;
  useEffect(() => { selectedRef.current = selected; }, [selected]);
  const search = useCallback(async (explicit = false) => {
    window.clearTimeout(timer.current);
    const id = ++requestId.current;
    const text = queryRef.current.trim();
    if (text.length < 3 || selectedRef.current.length >= max) return;
    setDebouncing(false); setSearching(true); setOpen(true); setSearchFailed(false);
    try {
      const response = await onboardingRequest<{ candidates: Creator[] }>(`/creator-search?${new URLSearchParams({ q: text, ...(projectId ? { projectId } : {}) })}`);
      if (id !== requestId.current) return;
      setResults(response.candidates); setActive(0); failedEpisode.current = false;
    } catch {
      if (id !== requestId.current) return;
      setSearchFailed(true);
      if (explicit || !failedEpisode.current) notify({ type: 'error', title: t('error'), id: 'onboarding-search' });
      failedEpisode.current = true;
    } finally { if (id === requestId.current) setSearching(false); }
  }, [t, projectId, max]);
  useEffect(() => () => { requestId.current++; window.clearTimeout(timer.current); }, []);
  const available = results.filter((creator) => !selected.some((item) => item.id === creator.id));
  const suggestions = candidates.filter((creator) => !selected.some((item) => item.id === creator.id)).slice(0, 3);
  const choose = (creator: Creator, source: 'suggestion' | 'search') => {
    if (disabled || full || selected.some((item) => item.id === creator.id)) return;
    onChoose(creator); requestId.current++; window.clearTimeout(timer.current);
    queryRef.current = ''; setQuery(''); setOpen(false); setSearching(false); setDebouncing(false); setResults([]); setActive(0);
    if (source === 'search') input.current?.focus();
  };
  const keydown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') { requestId.current++; setOpen(false); setSearching(false); setDebouncing(false); window.clearTimeout(timer.current); }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && available.length) {
      event.preventDefault(); setOpen(true);
      setActive((current) => (current + (event.key === 'ArrowDown' ? 1 : available.length - 1)) % available.length);
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (open && !searching && available[active]) choose(available[active], 'search'); else void search(true);
    }
  };
  return <>
    <div className={styles.searchWrap} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <div className={density ? `${styles.searchControl} ${styles.compactSearch}` : styles.searchControl}><Search aria-hidden="true" />
        <Input ref={input} value={query} type="text" autoComplete="off" placeholder={t('searchPlaceholder')} aria-label={t('searchPlaceholder')}
          role="combobox" aria-autocomplete="list" aria-expanded={open && !full} aria-controls={listId}
          aria-activedescendant={open && !searching && !debouncing && available[active] ? `${listId}-${available[active].id}` : undefined}
          disabled={disabled || full} onKeyDown={keydown} onFocus={() => { if (queryRef.current.trim().length >= 3) setOpen(true); }}
          onChange={(event) => {
            requestId.current++; window.clearTimeout(timer.current);
            queryRef.current = event.target.value; setQuery(event.target.value); setResults([]); setActive(0); setSearchFailed(false);
            const eligible = event.target.value.trim().length >= 3;
            setOpen(eligible); setDebouncing(eligible); setSearching(false);
            if (eligible) timer.current = window.setTimeout(() => void search(), 300);
          }} />
        <Button type="button" variant={phone ? 'icon' : 'primary'} aria-label={phone ? t('search') : undefined} disabled={disabled || full || searching || query.trim().length < 3} aria-busy={searching || undefined} onClick={() => void search(true)}>{phone ? <Search aria-hidden="true" /> : <span>{t('search')}</span>}</Button>
      </div>
      {open && !full ? <div className={styles.results} id={listId} role="listbox" aria-label={t('searchResults')}>
        {searching || debouncing ? <div className={styles.loadingRow}><Spinner aria-hidden="true" />{t('searching')}</div>
          : searchFailed ? <Button variant="ghost" onClick={() => void search(true)}>{t('retry')}</Button>
          : available.length ? available.map((creator, index) => <button key={creator.id} id={`${listId}-${creator.id}`} type="button" className={`${styles.result} ${index === active ? styles.current : ''}`} role="option" aria-selected={index === active} onPointerDown={(event) => event.preventDefault()} onClick={() => choose(creator, 'search')}><CreatorIdentity creator={creator} /></button>)
          : <div className={styles.searchEmpty}>{t('searchEmpty')}</div>}
      </div> : null}
    </div>
    {!full ? <div className={styles.suggestions} onPointerEnter={() => onInteract(true)} onPointerLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) onInteract(false); }}
      onFocus={() => onInteract(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(':hover')) onInteract(false); }}>
      <p className={density ? styles.compactHint : styles.hint}>{t('searchHint')}</p>
      {suggestions.length ? <div><div className={styles.groupLabel}>{t('suggested')}</div><div className={styles.suggestedGrid}>{suggestions.map((creator) => <Button key={creator.id} type="button" variant="ghost" className={styles.suggested} disabled={disabled} onClick={() => choose(creator, 'suggestion')}><CreatorIdentity creator={creator} /></Button>)}</div></div> : null}
      {loading ? <div className={styles.loadingRow}><Spinner aria-hidden="true" />{t('loadingCreators')}</div> : null}
    </div> : null}
  </>;
}

/** The remove X of a creator slot (Context and the Authors picker): the first click arms it and says so; a second click on the same
 * creator inside the window removes it. */
export function useCreatorRemove(creators: Array<{ id: string; handle: string }>, remove: (id: string) => void, confirm: (handle: string) => string) {
  const armed = useRef<{ id: string; timer: number } | null>(null);
  useEffect(() => () => { if (armed.current) window.clearTimeout(armed.current.timer); }, []);
  return (id: string) => {
    const creator = creators.find((item) => item.id === id);
    if (!creator) return;
    if (armed.current?.id === id) {
      window.clearTimeout(armed.current.timer); armed.current = null;
      remove(id);
      return;
    }
    if (armed.current) window.clearTimeout(armed.current.timer);
    armed.current = { id, timer: window.setTimeout(() => { armed.current = null; }, REMOVE_CONFIRM_MS) };
    notify({ type: 'info', title: confirm(creator.handle.replace(/^@/, '')) });
  };
}

type Props = Omit<SearchProps, 'selected'> & { selected: Creator[]; onRemove: (id: string) => void };

export function CreatorSelection({ candidates, selected, loading, disabled, onChoose, onRemove, onInteract }: Props) {
  const t = useTranslations('onboarding');
  const searchRef = useRef<HTMLInputElement>(null);
  return <div className={`${styles.panel} ${styles.creatorsPanel}`}>
    <CreatorSearchPanel candidates={candidates} selected={selected} loading={loading} disabled={disabled} onChoose={onChoose} onInteract={onInteract} inputRef={searchRef} />
    <div><div className={styles.groupLabel}>{t('selected', { count: selected.length })}</div><CreatorSlots selected={selected} onRemove={onRemove} disabled={disabled} onEmptyClick={() => searchRef.current?.focus()} /></div>
  </div>;
}
