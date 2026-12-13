'use client';

import { MOD_LABEL } from '../tool-hotkeys';
import { Popover } from '@base-ui/react/popover';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { DictationButton } from '../dictation/dictation-button';
import { insertAtCaret } from '../dictation/insert-at-caret';
import { usePopoverGutter } from '../popover-gutter';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { REWRITE_GROUPS, type RewriteCommand, type RewriteOverlay } from './rewrite-overlay';
import { textareaCaretInParent, textareaOffsetRect } from './selection-geometry';
import { usePartRewrite, type PartRewrite, type RewriteFetch } from './use-part-rewrite';
import { AI_ICONS } from './ai-icons';
import { useProducts } from '@/components/context/products/product-model';
import composerStyles from '../composer.module.css';
import popoverStyles from '@/components/ui/popover.module.css';
import styles from './ai.module.css';
import replyStyles from '@/components/dash/feeds/reply.module.css';

/** A plain textarea hosts the same selection rewrite engine as a composer part. */
export function useTextareaRewrite(id: string, text: string, onChange: (text: string) => void, fetchImpl: RewriteFetch, onInsert?: () => void): PartRewrite {
  const host = useMemo(() => ({
    updatePart: (_id: string, patch: { text?: string }) => { if (patch.text !== undefined) onChange(patch.text); },
  }), [onChange]);
  return usePartRewrite(host, { id, text }, fetchImpl, onInsert);
}

/**
 * The Improve menu body on every surface, built as the Generate reply panel: the instruction field on top, then the presets as
 * two-column tone chips under their headings, and the Pitch chip centred across both columns. The caller decides what a command
 * does; this only shows and reports it.
 */
export function ImproveMenuContent({ busy, onRun, onOpenContext }: { busy: boolean; onRun: (command: RewriteCommand) => void; onOpenContext: () => void }) {
  const t = useTranslations('dashboard.composer.ai');
  const hasProduct = useProducts().length > 0;
  return <div className={styles.improveBody}>
    <InstructionField placeholder={t('describe')} disabled={busy} onSubmit={(instruction) => onRun({ instruction })} />
    <RewritePresets disabled={busy} itemRole="menuitem" onRun={onRun} />
    <div role="group" aria-label={t('group.goal')} className={styles.improveGroup}>
      <span className={styles.sectionHeading}>{t('group.goal')}</span>
      <div className={replyStyles.tones}>
        <Hint label={t('pitchHint')} disabled={hasProduct}>
          <Button type="button" variant="tone" tone="pitch" role="menuitem" className={replyStyles.pitchChip} data-composer-ai-action="pitch"
            data-muted={!hasProduct || undefined} onClick={() => (hasProduct ? onRun({ action: 'pitch' }) : onOpenContext())}>
            <AI_ICONS.pitch size={16} />{t('pitch')}</Button>
        </Hint>
      </div>
    </div>
  </div>;
}

 
export function DmImproveMenuContent({ busy, onRun }: { busy: boolean; onRun: (command: RewriteCommand) => void }) {
  return <div className={styles.improveBody}>
    <RewritePresets disabled={busy} itemRole="menuitem" onRun={onRun} groups={DM_PRESETS} />
  </div>;
}
const DM_PRESETS: typeof REWRITE_GROUPS = [{ heading: null, actions: ['improve_grammar', 'translate_en'] }];

 
export function ImproveMenu({ rewrite, disabledHint, onOpenContext }: { rewrite: PartRewrite; disabledHint: string | null; onOpenContext: () => void }) {
  const t = useTranslations('dashboard.composer.ai');
  const [open, setOpen] = useState(false);
  const busy = rewrite.running;
  const gutter = usePopoverGutter();
  const blocked = disabledHint !== null || rewrite.overlay !== null;
  const ImproveGlyph = AI_ICONS.improve;
  const BusyGlyph = AI_ICONS.busy;
  return (
    <Popover.Root open={open} onOpenChange={(next) => { if (!blocked || !next) setOpen(next); }}>
      <span className={`${composerStyles.toolSlot} ${composerStyles.toolSlotSmall}`}>
      <Hint label={disabledHint ?? `${t('improve')} (${MOD_LABEL}+K)`} disabled={open}>
        <Popover.Trigger
          render={<Button variant="tool" aria-label={t('improve')} aria-disabled={blocked || undefined} aria-busy={busy || undefined}
            data-composer-tool="improve" data-composer-ai-running={busy || undefined} />}
        >
          {busy ? <BusyGlyph className={styles.spin} /> : <ImproveGlyph />}
        </Popover.Trigger>
      </Hint>
      </span>
      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={8} collisionPadding={gutter} className={composerStyles.positioner}>
          <Popover.Popup className={`${styles.aiPopover} ${styles.menu}`} role="menu" aria-label={t('improve')} data-composer-ai-menu>
            <ImproveMenuContent busy={busy} onRun={(command) => { setOpen(false); void rewrite.run(command); }} onOpenContext={() => { setOpen(false); onOpenContext(); }} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}



function RewritePresets({ onRun, disabled, itemRole, groups = REWRITE_GROUPS }: { onRun: (command: RewriteCommand) => void; disabled: boolean; itemRole?: 'menuitem'; groups?: typeof REWRITE_GROUPS }) {
  const t = useTranslations('dashboard.composer.ai');
  return (
    <>
      {groups.map((group) => (
        <div key={group.heading ?? 'top'} role="group" aria-label={group.heading ? t(`group.${group.heading}`) : undefined} className={styles.improveGroup}>
          {group.heading ? <span className={styles.sectionHeading}>{t(`group.${group.heading}`)}</span> : null}
          <div className={replyStyles.tones}>
            {group.actions.map((action) => {
              const Icon = AI_ICONS[action];
              return <Button key={action} type="button" variant="tone" role={itemRole} disabled={disabled} onClick={() => onRun({ action })} data-composer-ai-action={action}>
                <Icon size={16} />{t(`action.${action}`)}</Button>;
            })}
          </div>
        </div>
      ))}
    </>
  );
}

/** The instruction field of the Improve menu and the selection popover, in the Generate thoughts look. Enter submits and clears it; Shift+Enter is a new line. */
export function InstructionField({ placeholder, disabled, autoFocus = false, onSubmit }: {
  placeholder: string; disabled: boolean; autoFocus?: boolean; onSubmit: (text: string) => void;
}) {
  const [instruction, setInstruction] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  return (
    <div className={replyStyles.thoughtsBox}>
    <Textarea
      ref={field}
      className={replyStyles.thoughts}
      placeholder={placeholder}
      aria-label={placeholder}
      value={instruction}
      disabled={disabled}
      autoFocus={autoFocus}
      onChange={(event) => setInstruction(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.shiftKey) return;
        event.preventDefault();
        const text = instruction.trim();
        if (!text || disabled) return;
        setInstruction('');
        onSubmit(text);
      }}
      data-composer-ai-instruction
    />
    <div className={replyStyles.thoughtsTools}>
      <DictationButton toggles={false} disabled={disabled} onText={(text) => {
        const node = field.current;
        const start = node?.selectionStart ?? instruction.length;
        const next = insertAtCaret(instruction, { start, end: node?.selectionEnd ?? start }, text, 2000);
        setInstruction(next.value);
        requestAnimationFrame(() => node?.setSelectionRange(next.caret, next.caret));
      }} />
    </div>
    </div>
  );
}



export function RewritePopover({ rewrite, toolbar, caret, diffRef, container, receivesPointer = false, locked = false }: {
  rewrite: PartRewrite;
  /** The extension's shared operation gate is held by a write or flight in any reply box: the controls wait and keep their input. Default off. */
  locked?: boolean;
  toolbar: RefObject<HTMLElement | null>;
  /** The caret's viewport rect now. Must be stable; sampled once when an AI session starts. */
  caret: () => DOMRect | null;
  /** The rendered diff block. A diff session anchors below it (flipping above when there is no room), so the popover never covers the text it asks about. */
  diffRef?: RefObject<HTMLElement | null>;
   
  container?: HTMLElement;
   
  receivesPointer?: boolean;
}) {
  const t = useTranslations('dashboard.composer.ai');
  const gutter = usePopoverGutter();
  const overlay = rewrite.overlay;
  const diff = overlay !== null && overlay.candidate !== null;
  const open = overlay !== null && (overlay.status === 'prompt' || diff);
  const running = overlay?.status === 'running';
  const session = overlay !== null;
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const [anchored, setAnchored] = useState(false);
  // A new AI session samples the caret once; prompt, thinking and diff then stay under that point.
  if (session !== anchored) {
    setAnchored(session);
    setAnchorRect(session ? caret() : null);
  }
  // A diff session sits below the whole diff block (Floating UI flips it above when there is no room below); prompt and thinking stay under the caret.
  // The refs are read only when the popover positions itself, never during render.
  // A new candidate is a new anchor object, so the positioner re-reads the diff's current bounds: a virtual anchor is not observed for
  // resize, and a follow-up can make the diff taller or shorter. While one candidate stands the anchor object is stable.
  const diffCandidate = overlay?.candidate ?? null;
  const diffAnchor = useMemo(() => diffRef && { getBoundingClientRect: () => (diffRef.current ?? toolbar.current ?? document.body).getBoundingClientRect() }, [diffRef, toolbar, diffCandidate]);
  const anchor = diff && diffAnchor ? diffAnchor : (anchorRect ? { getBoundingClientRect: () => anchorRect } : toolbar);
  const ThinkingGlyph = AI_ICONS.thinking;
  const AcceptGlyph = AI_ICONS.accept;
  const RejectGlyph = AI_ICONS.reject;

  return (
    <Popover.Root open={open || running} onOpenChange={(next) => { if (!next) rewrite.dismiss(); }}>
      <Popover.Portal container={container}>
        <Popover.Positioner anchor={anchor} side="bottom" align="start" sideOffset={8} collisionPadding={gutter} className={receivesPointer ? `${composerStyles.positioner} ${popoverStyles.receivesPointer}` : composerStyles.positioner}>
          <Popover.Popup
            className={`${styles.aiPopover} ${running && !diff ? styles.thinking : styles.popover}${receivesPointer ? ` ${popoverStyles.receivesPointer}` : ''}`}
            aria-label={running && !diff ? t('thinking') : t('popover')}
            role={running && !diff ? 'status' : undefined}
            initialFocus={running && !diff ? false : true}
            data-composer-ai-thinking={running && !diff || undefined}
            data-composer-ai-popover={running && !diff ? 'thinking' : diff ? 'diff' : 'prompt'}
          >
            {running && !diff ? <>
              <ThinkingGlyph size={16} className={styles.thinkingIcon} />
              {t('thinking')}
            </> : <>
            {diff ? (
              <div className={styles.decision}>
                <Button variant="primary" size="S" disabled={running || locked} onClick={rewrite.accept} data-composer-ai-accept>
                  <AcceptGlyph size={16} />
                  {t('accept')}
                </Button>
                <Button variant="secondary" size="S" disabled={running || locked} onClick={rewrite.reject} data-composer-ai-reject>
                  <RejectGlyph size={16} />
                  {t('reject')}
                </Button>
              </div>
            ) : null}
            {diff ? <div className={styles.divider} role="separator" /> : null}
            <InstructionField placeholder={diff ? t('followUp') : t('describe')} disabled={running || locked} autoFocus={!diff}
              onSubmit={(text) => void rewrite.run({ instruction: text })} />
            <RewritePresets disabled={running || locked} onRun={(command) => void rewrite.run(command)} />
            </>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Splits `text` around the rewritten span of `overlay` for the inline diff. */
function spans(overlay: RewriteOverlay, text: string) {
  const prefix = overlay.around?.prefix.length ?? 0;
  const suffix = overlay.around?.suffix.length ?? 0;
  return { before: text.slice(0, prefix), changed: text.slice(prefix, text.length - suffix), after: text.slice(text.length - suffix) };
}



export function RewriteDiff({ overlay, nodeRef }: { overlay: RewriteOverlay; nodeRef?: RefObject<HTMLDivElement | null> }) {
  const t = useTranslations('dashboard.composer.ai');
  if (overlay.candidate === null) return null;
  const was = spans(overlay, overlay.liveText);
  const now = spans(overlay, overlay.candidate);
  return (
    <div ref={nodeRef} className={styles.diff} aria-label={t('diffLabel')} data-composer-ai-diff>
      <p className={styles.diffLine} data-composer-ai-original>
        {was.before}<mark className={styles.removed}>{was.changed}</mark>{was.after}
      </p>
      <p className={styles.diffLine} data-composer-ai-candidate>
        <span className={styles.gutter} aria-hidden="true">+</span>
        {now.before}<mark className={styles.added}>{now.changed}</mark>{now.after}
      </p>
    </div>
  );
}

/** The tip's box and the gaps it keeps: 28px tall, 6px off the line, 8px from the viewport edge. */
const TIP_HEIGHT = 28;
const TIP_WIDTH = 170;
const TIP_GAP = 6;
const VIEWPORT_MARGIN = 8;


export function SelectionTip({ textarea, onOpen }: {
  textarea: RefObject<HTMLTextAreaElement | null>;
  onOpen: (selection: { start: number; end: number }) => void;
}) {
  const t = useTranslations('dashboard.composer.ai');
  const [tip, setTip] = useState<{ start: number; end: number; top: number; left: number; flipped: boolean } | null>(null);

  useEffect(() => {
    const update = () => {
      const node = textarea.current;
      if (!node || document.activeElement !== node || node.selectionStart === node.selectionEnd || node.readOnly) {
        setTip(null);
        return;
      }
      // Coordinates in the textarea's containing block, where the tip is positioned: just above the selection's
      // first line at its start, clamped inside the textarea; below the line when the viewport has no room above.
      const caret = textareaCaretInParent(node, node.selectionStart);
      const viewport = textareaOffsetRect(node, node.selectionStart);
      if (!caret || !viewport) return;
      const flipped = viewport.top < TIP_HEIGHT + TIP_GAP + VIEWPORT_MARGIN;
      setTip({
        start: node.selectionStart,
        end: node.selectionEnd,
        top: flipped ? caret.top + caret.height + TIP_GAP : caret.top,
        left: Math.min(Math.max(0, caret.left), Math.max(0, node.clientWidth - TIP_WIDTH)),
        flipped,
      });
    };
    document.addEventListener('selectionchange', update);
    const node = textarea.current;
    node?.addEventListener('blur', update);
    node?.addEventListener('scroll', update);
    return () => {
      document.removeEventListener('selectionchange', update);
      node?.removeEventListener('blur', update);
      node?.removeEventListener('scroll', update);
    };
  }, [textarea]);

  if (!tip) return null;
  const Glyph = AI_ICONS.improve;
  return (
    <button
      type="button"
      className={styles.tip}
      style={{ top: tip.top, left: tip.left, transform: tip.flipped ? 'none' : undefined }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        onOpen({ start: tip.start, end: tip.end });
        setTip(null);
      }}
      data-composer-ai-tip
    >
      <Glyph size={16} />
      {t('tip')}
      <kbd className={styles.kbd}>⌘K</kbd>
    </button>
  );
}
