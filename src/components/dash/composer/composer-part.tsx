'use client';

import { CirclePlus, Flag, GripVertical, TriangleAlert, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { flushSync } from 'react-dom';
import { useCallback, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { useIsPhone } from '@/components/ui/modal';
import { IdentityLine } from '@/components/dash/account/identity-line';
import { weightedLength } from '@/lib/platforms/weighted';
import { ProfileAvatar } from '../account/profile-avatar';
import { CharCounter } from './char-ring';
import type { ComposerPart } from './composer-client';
import { partHasMedia, partIsIncomplete, partWeightedLength, X_POST_LIMIT } from './composer-model';
import { EmojiPicker } from './emoji-picker';
import { MoreMenu } from './more-menu';
import { DictationButton } from './dictation/dictation-button';
import type { DictationCaptureStarter } from './dictation/capture';
import { insertAtCaret } from './dictation/insert-at-caret';
import { NEW_POLL, PollEditor } from './poll-editor';
import { applyStyleToSelection, wordRangeAt, type TextStyle } from './unicode-format';
import { notify } from '@/lib/toast';
import type { ComposerController } from './use-composer';
import styles from './composer.module.css';
import { ImproveMenu, RewriteDiff, RewritePopover, SelectionTip } from './ai/rewrite-ui';
import { AI_ICONS } from './ai/ai-icons';
import { textareaOffsetRect } from './ai/selection-geometry';
import { usePartRewrite } from './ai/use-part-rewrite';
import { GifPicker, GifTile } from './gif/gif-picker';
import { MediaButton, PartPhotoGrid } from './media/part-media';
import { usePartPhotos } from './media/use-part-photos';
import { useRemixRun } from './remix-menu';

 
export type ComposerIdentity = { name: string; handle: string; avatarUrl: string | null; initials: string; verified?: boolean; /** The stable account id: the key the dictation toggles are remembered for. */ userId?: string };

/** The UTF-16 offset where the text's X weighted length first passes the limit (binary search). */
function foldOffset(text: string): number | null {
  if (weightedLength('x', text) <= X_POST_LIMIT) return null;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (weightedLength('x', text.slice(0, middle)) <= X_POST_LIMIT) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function ComposerPartEditor({
  composer,
  part,
  index,
  count,
  previousPartId,
  identity,
  foldVisible,
  onToggleFold,
  onDisclosures,
  registerTextarea,
  focusPart,
  drag,
  desktopLayout,
  phoneToolbar,
  onOpenContext,
  dictation,
}: {
  composer: ComposerController;
  part: ComposerPart;
  index: number;
  count: number;
  /** The part above this one; Backspace in an empty part removes it and the caret moves there. */
  previousPartId: string | null;
  identity: ComposerIdentity;
  foldVisible: boolean;
  onToggleFold: () => void;
  onDisclosures: (partId: string) => void;
  registerTextarea: (partId: string, node: HTMLTextAreaElement | null) => void;
  focusPart: (partId: string, caret?: 'end') => void;
  /** Sidebar: the desktop toolbar (GIF, emoji) at any width; the phone switch applies only to the dashboard and real phones. */
  desktopLayout?: boolean;
  /** The extension panel is phone-sized at any window width: its toolbar takes the phone layout. */
  phoneToolbar?: boolean;
  /** Opens Context at Your products: the dashboard's action, or the extension's new tab. */
  onOpenContext: () => void;
  /** The dictation provider: the website's by default, the extension's injected capture in the panel. */
  dictation?: DictationCaptureStarter;
  drag: {
    dragging: boolean;
    dropTarget: boolean;
    onDragStart: (event: DragEvent) => void;
    onDragOver: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
    onDragEnd: () => void;
  };
}) {
  const t = useTranslations('dashboard.composer');
  const viewportPhone = useIsPhone();
  const phone = phoneToolbar || (viewportPhone && !desktopLayout);
  const [picker, setPicker] = useState<'emoji' | 'gif' | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const markerRef = useRef<HTMLSpanElement | null>(null);
  const caret = useRef({ start: part.text.length, end: part.text.length });
  const [hasSelection, setHasSelection] = useState(false);
  const [foldTop, setFoldTop] = useState<number | null>(null);
  const readOnly = composer.readOnly;
  const length = partWeightedLength(part);
  // F2: the poll being filled in shows (and marks the part Incomplete) before it is saved.
  const poll = composer.pollFor(part.id);
  const incomplete = partIsIncomplete({ ...part, poll }, count);
  const overAtPublish = composer.overLimit.has(index);
  const threadAdditions = count > 1 && (composer.draft.threadOptions.autoNumber || composer.draft.threadOptions.finisher);
  const fold = foldVisible ? foldOffset(part.text) : null;
   
  const photos = usePartPhotos(composer, part);
  const rewrite = usePartRewrite(composer, part);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const diffRef = useRef<HTMLDivElement | null>(null);
  // The toolbar node as state, so the phone pickers can anchor on it during render without reading a ref.
  const [toolbarNode, setToolbarNode] = useState<HTMLDivElement | null>(null);
  const setToolbar = useCallback((node: HTMLDivElement | null) => { toolbarRef.current = node; setToolbarNode(node); }, []);
  const caretRect = useCallback(() => {
    const node = textareaRef.current;
    return node ? textareaOffsetRect(node, node.selectionEnd) : null;
  }, []);
  const showingDiff = rewrite.overlay?.candidate != null;
  // The card's ⋮ menu opens the composer with a source and a mode; the first part runs that mode once (see useRemixRun).
  useRemixRun({ composer, propose: rewrite.propose, index, readOnly });
  const gifBlockedHint = part.photos.length > 0 || photos.tiles.length > 0
    ? t('gif.withMedia')
    : part.gif ? t('gif.onlyOne') : poll ? t('gif.withPoll') : null;

  const setTextarea = useCallback((node: HTMLTextAreaElement | null) => {
    textareaRef.current = node;
    registerTextarea(part.id, node);
  }, [part.id, registerTextarea]);

  // Auto-grow: `field-sizing: content` does it natively; other browsers get the measured height,
  // re-measured when the column width changes (the drawer and the phone layout re-wrap the text).
  useLayoutEffect(() => {
    const node = textareaRef.current;
    if (!node || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) return;
    const measure = () => {
      node.style.height = 'auto';
      node.style.height = `${node.scrollHeight}px`;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    let width = node.clientWidth;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width) return;
      width = node.clientWidth;
      measure();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [part.text]);

  // The fold guide sits under the line where the 280th weighted character ends.
  useLayoutEffect(() => {
    if (fold === null) return;
    const marker = markerRef.current;
    const mirror = mirrorRef.current;
    if (!marker || !mirror) return;
    setFoldTop(marker.offsetTop + marker.offsetHeight);
  }, [fold, part.text]);

  const replaceText = (value: string, start: number, end: number) => {
    composer.setPartText(part.id, value);
    caret.current = { start, end };
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(start, end);
    });
  };

  const applyStyle = (style: TextStyle) => {
    const node = textareaRef.current;
    const start = node?.selectionStart ?? caret.current.start;
    const end = node?.selectionEnd ?? caret.current.end;
    if (start !== end) {
      const next = applyStyleToSelection(part.text, start, end, style);
      replaceText(next.value, next.start, next.end);
      return;
    }
    // No selection: the word the caret is in (or right after) takes the style; no word means nothing to style.
    const word = wordRangeAt(part.text, start);
    if (word === null) {
      notify({ type: 'info', title: t('toolbar.selectTextToFormat') });
      return;
    }
    const next = applyStyleToSelection(part.text, word.start, word.end, style);
    replaceText(next.value, next.start, next.end);
  };

  const insertEmoji = (emoji: string) => {
    const { start, end } = caret.current;
    const { value, caret: next } = insertAtCaret(part.text, { start, end }, emoji);
    replaceText(value, next, next);
  };
  // Dictated text lands at the caret as its own undo step; the value is committed before the caret is placed.
  const insertDictation = (text: string) => {
    const node = textareaRef.current;
    const { value, caret: next } = insertAtCaret(node?.value ?? part.text, node ? { start: node.selectionStart, end: node.selectionEnd } : caret.current, text);
    flushSync(() => composer.updatePart(part.id, { text: value }));
    caret.current = { start: next, end: next };
    node?.setSelectionRange(next, next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Backspace' && !readOnly && part.text === '' && previousPartId !== null) {
      // An empty thread part goes on Backspace, and the caret lands at the end of the part above it.
      event.preventDefault();
      composer.removePart(part.id);
      focusPart(previousPartId, 'end');
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (!mod || readOnly) return;
    const key = event.key.toLowerCase();
    if (event.key === 'Enter') {
      event.preventDefault();
      // ⌘⇧↵ only schedules; ⌘↵ only adds a part (audit п.5: never both).
      if (event.shiftKey) {
        if (composer.canSubmit && composer.draft.status !== 'scheduled') void composer.scheduleNext();
      } else {
        focusPart(composer.addPartAfter(part.id));
      }
    } else if (key === 'b' || key === 'i') {
      event.preventDefault();
      applyStyle(key === 'b' ? 'bold' : 'italic');
    } else if (key === 'z') {
      event.preventDefault();
      if (event.shiftKey) composer.redo();
      else composer.undo();
    } else if (key === 'y') {
      event.preventDefault();
      composer.redo();
    } else if (key === 'k') {
       
      event.preventDefault();
      const node = event.currentTarget;
      const selection = node.selectionStart !== node.selectionEnd ? { start: node.selectionStart, end: node.selectionEnd } : null;
      rewrite.openPrompt(selection);
    }
  };

  const pollBlockedHint = partHasMedia(part) ? t('more.pollWithMedia') : poll ? t('more.pollExists') : null;
  const disclosureOn = part.disclosures.paidPartnership || part.disclosures.madeWithAi;
  const trackCaret = () => {
    const node = textareaRef.current;
    if (!node) return;
    caret.current = { start: node.selectionStart, end: node.selectionEnd };
    setHasSelection(node.selectionStart !== node.selectionEnd);
  };

  // The status line sits on its own row under the text, so it can never overlap the tool row's counter.
  const statusNode = incomplete ? (
    <Hint label={poll && part.text.trim() !== '' ? t('pollInvalid') : t('incompleteHint')} toggle>
      <span className={styles.incomplete} data-composer-incomplete tabIndex={0}>
        <TriangleAlert size={15} aria-hidden="true" />
        {t('incomplete')}
      </span>
    </Hint>
  ) : overAtPublish ? (
    <Hint label={t('overLimitHint', { limit: composer.charLimit })} toggle>
      <span className={styles.incomplete} data-composer-over-limit tabIndex={0}>
        <TriangleAlert size={15} aria-hidden="true" />
        {t('overLimit')}
      </span>
    </Hint>
  ) : null;

  return (
    <div
      className={styles.part}
      data-composer-part={index + 1}
      data-dragging={drag.dragging || undefined}
      data-drop-target={drag.dropTarget || undefined}
      onDragOver={drag.onDragOver}
      onDrop={drag.onDrop}
    >
      <div className={styles.partRow}>
      <div className={styles.avatarColumn} data-composer-avatar-column>
        {count > 1 && !readOnly ? (
          <Hint label={t('dragToReorder')}>
            <button
              type="button"
              className={styles.dragHandle}
              aria-label={t('dragToReorder')}
              draggable
              onDragStart={drag.onDragStart}
              onDragEnd={drag.onDragEnd}
              data-composer-drag
            >
              <GripVertical size={16} aria-hidden="true" />
            </button>
          </Hint>
        ) : null}
        <ProfileAvatar avatarUrl={identity.avatarUrl} fallback={identity.initials} className={styles.avatar} />
        {index < count - 1 ? <span className={styles.connector} aria-hidden="true" /> : null}
      </div>
      <div className={styles.partContent}>
        <div className={styles.identityRow}>
          <IdentityLine name={identity.name} handle={identity.handle || null} verified={identity.verified} />
          {index > 0 && !readOnly ? (
            <Hint label={t('removePart')}>
              <Button variant="tool" aria-label={t('removePart')} data-composer-remove-part onClick={() => composer.removePart(part.id)}>
                <X size={16} aria-hidden="true" />
              </Button>
            </Hint>
          ) : null}
        </div>
        <div className={styles.editorArea}>
          <textarea
            ref={setTextarea}
            className={styles.textarea}
            hidden={showingDiff}
            value={part.text}
            placeholder={t('placeholder')}
            readOnly={readOnly}
            aria-readonly={readOnly || undefined}
            aria-label={count > 1 ? t('partLabel', { number: index + 1 }) : t('editorLabel')}
            data-composer-textarea={index + 1}
            onChange={(event) => {
              composer.setPartText(part.id, event.currentTarget.value);
              caret.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd };
            }}
            onSelect={trackCaret}
            onKeyUp={trackCaret}
            onMouseUp={trackCaret}
            onKeyDown={onKeyDown}
          />
          {fold !== null ? (
            <div ref={mirrorRef} className={styles.mirror} aria-hidden="true">
              {part.text.slice(0, fold)}
              <span ref={markerRef}>{'\u200b'}</span>
            </div>
          ) : null}
          {fold !== null && foldTop !== null ? (
            <div className={styles.foldGuide} style={{ top: foldTop }} aria-hidden="true" data-composer-fold>
              <span className={styles.foldLabel}>{t('showMore')}</span>
            </div>
          ) : null}
          {rewrite.overlay && showingDiff ? <RewriteDiff overlay={rewrite.overlay} nodeRef={diffRef} /> : null}
          {readOnly || rewrite.overlay ? null : <SelectionTip textarea={textareaRef} onOpen={rewrite.openPrompt} />}
        </div>
        {poll ? (
          <fieldset className={styles.plainFieldset} disabled={readOnly}>
            <PollEditor
              poll={poll}
              onChange={(next) => composer.setPartPoll(part.id, next)}
              onRemove={() => composer.setPartPoll(part.id, null)}
            />
          </fieldset>
        ) : null}
        <PartPhotoGrid photos={photos} readOnly={readOnly} />
        {part.gif ? <GifTile gif={part.gif} readOnly={readOnly} onRemove={() => composer.updatePart(part.id, { gif: null })} /> : null}
        {readOnly || statusNode === null ? null : <div className={styles.partStatus}>{statusNode}</div>}
        {readOnly ? null : <div ref={setToolbar} className={styles.toolbar} role="toolbar" aria-label={t('toolbar.label')}>
          <span className={styles.toolbarStart} />
          <div className={styles.tools} data-composer-tools>
          <span className={styles.ringSlot}><CharCounter length={length} limit={composer.charLimit} note={threadAdditions ? t('ringThreadHint') : undefined} /></span>
          {count > 1 ? <span className={styles.partNumber} data-composer-part-number>#{index + 1}</span> : null}
          <MediaButton photos={photos} />
          {phone ? null : <GifPicker blockedReason={gifBlockedHint} onPick={(gif) => composer.updatePart(part.id, { gif })} />}
          {phone ? null : <EmojiPicker onPick={insertEmoji} />}
          <Hint label={hasSelection ? t('toolbar.bold') : t('toolbar.boldHint')}>
            <Button variant="tool" aria-label={t('toolbar.bold')} data-composer-tool="bold"
              onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={() => applyStyle('bold')}>
              <AI_ICONS.bold />
            </Button>
          </Hint>
          <Hint label={hasSelection ? t('toolbar.italic') : t('toolbar.italicHint')}>
            <Button variant="tool" aria-label={t('toolbar.italic')} data-composer-tool="italic"
              onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={() => applyStyle('italic')}>
              <AI_ICONS.italic />
            </Button>
          </Hint>
          <DictationButton onText={insertDictation} scope={identity.userId ?? ''} capture={dictation} />
          <ImproveMenu rewrite={rewrite} disabledHint={part.text.trim() === '' ? t('ai.empty') : null} onOpenContext={onOpenContext} />
          {phone ? null : <Hint label={t('toolbar.disclosures')}>
            <span className={styles.toolWrap}>
              <Button variant="tool" aria-label={t('toolbar.disclosures')} data-composer-tool="disclosures"
                data-active={disclosureOn || undefined} onClick={() => onDisclosures(part.id)}>
                <Flag size={16} aria-hidden="true" />
              </Button>
              {disclosureOn ? <span className={styles.flagDot} data-composer-disclosure-on aria-hidden="true" /> : null}
            </span>
          </Hint>}
          <Hint label={t('toolbar.addPart')}>
            <Button variant="tool" aria-label={t('toolbar.addPart')} data-composer-tool="add-part"
              onClick={() => focusPart(composer.addPartAfter(part.id))}>
              <CirclePlus size={16} aria-hidden="true" />
            </Button>
          </Hint>
          <MoreMenu
            composer={composer}
            partId={part.id}
            pollBlockedHint={pollBlockedHint}
            onAddPoll={() => composer.setPartPoll(part.id, NEW_POLL)}
            onDisclosures={() => onDisclosures(part.id)}
            onFixTells={(instruction) => void rewrite.run({ instruction })}
            foldVisible={foldVisible}
            onToggleFold={onToggleFold}
            phoneTools={phone ? { gifBlockedHint, onGif: () => setPicker('gif'), onEmoji: () => setPicker('emoji') } : undefined}
          />
          {phone ? (
            <>
              <EmojiPicker hideTrigger open={picker === 'emoji'} onOpenChange={(next) => setPicker(next ? 'emoji' : null)} anchor={toolbarNode} onPick={insertEmoji} />
              <GifPicker hideTrigger open={picker === 'gif'} onOpenChange={(next) => setPicker(next ? 'gif' : null)} anchor={toolbarNode} blockedReason={gifBlockedHint} onPick={(gif) => composer.updatePart(part.id, { gif })} />
            </>
          ) : null}
          </div>
        </div>}
        {readOnly ? null : <RewritePopover rewrite={rewrite} toolbar={toolbarRef} caret={caretRect} diffRef={diffRef} />}
      </div>
      </div>
    </div>
  );
}
