'use client';

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { Popover } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { notify } from '@/lib/toast';
import { usePopoverGutter } from '../popover-gutter';
import { AI_ICONS } from '../ai/ai-icons';
import aiStyles from '../ai/ai.module.css';
import { dictationTransport, type DictationAction, type DictationCapture, type DictationCaptureStarter } from './capture';
import styles from './dictation.module.css';
import { DICTATE_KEYS, installToolHotkeys } from '../tool-hotkeys';

/** Recording limits in ms: the 4:30 warning and the 5:00 auto-stop. */
const WARN_MS = 270_000;
const MAX_MS = 300_000;
const BARS = 24;
const TOGGLES_KEY = 'pm.dictation.toggles';

type Phase = 'idle' | 'recording' | 'loading';
interface Toggles { autoTranslate: boolean; improve: boolean }
const DEFAULT_TOGGLES: Toggles = { autoTranslate: false, improve: false };
const ZEROS = Array<number>(BARS).fill(0);

/**
 * The toggles per account, shared by every mounted dictation control. Storage reads and writes are mirrored in memory,
 * so denied storage keeps the choice for the session and every control sees the same value at once.
 */
const toggleMemory = new Map<string, string>();
const toggleListeners = new Set<() => void>();
function readToggleRaw(key: string): string | null {
  if (toggleMemory.has(key)) return toggleMemory.get(key) ?? null;
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function subscribeToggles(onChange: () => void) {
  // Another tab wrote this account's toggles: its mirror entry is dropped, so every mounted control reads the stored value.
  const onStorage = (event: StorageEvent) => {
    if (event.key?.startsWith(`${TOGGLES_KEY}:`)) toggleMemory.delete(event.key);
    onChange();
  };
  toggleListeners.add(onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    toggleListeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}
function parseToggles(raw: string | null): Toggles {
  if (!raw) return DEFAULT_TOGGLES;
  try {
    return { ...DEFAULT_TOGGLES, ...(JSON.parse(raw) as Partial<Toggles>) };
  } catch {
    return DEFAULT_TOGGLES;
  }
}
function useToggles(scope: string): [Toggles, (next: Toggles) => void] {
  const key = `${TOGGLES_KEY}:${scope}`;
  const raw = useSyncExternalStore(subscribeToggles, () => readToggleRaw(key), () => null);
  const write = (next: Toggles) => {
    const value = JSON.stringify(next);
    toggleMemory.set(key, value);
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Denied storage: the choice holds for this session through the memory mirror.
    }
    toggleListeners.forEach((listener) => listener());
  };
  return [parseToggles(raw), write];
}

export interface DictationButtonProps {
  /** The final text (the transcript, or the rewrite when an action is on). The caller inserts it at the caret. */
  onText: (text: string) => void;
  /** Auto-translate and Improve toggles in the pill. Off for the Generate thoughts box (mic only, action none). */
  toggles?: boolean;
  /** The signed-in account's stable user id: the key the toggles are remembered for (never the mutable handle). */
  scope?: string;
  /** Held while the caller is busy (the Generate thoughts box while it generates). */
  disabled?: boolean;
  /** The provider of recording and text. Default: the website's provider. */
  capture?: DictationCaptureStarter;
  /** The portal target of the pill: the extension's shadow layer. Omitted: the document body. */
  container?: HTMLElement;
  /** Pointer input reaches the pill, for a click-through container. */
  receivesPointer?: boolean;
}

function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}



/** A surface's dictation defaults (the extension's provider and shadow layer) for every DictationButton under it, nested menus included. */
export const DictationSurface = createContext<Pick<DictationButtonProps, 'capture' | 'container' | 'receivesPointer'>>({});

export function DictationButton(props: DictationButtonProps) {
  const surface = useContext(DictationSurface);
  const { onText, toggles: showToggles = true, scope = '', disabled = false } = props;
  const starter = props.capture ?? surface.capture ?? dictationTransport;
  const container = props.container ?? surface.container;
  const receivesPointer = props.receivesPointer ?? surface.receivesPointer ?? false;
  const t = useTranslations('dashboard.composer.dictation');
  const gutter = usePopoverGutter();
  const [phase, setPhase] = useState<Phase>('idle');
  const [toggles, setToggles] = useToggles(scope);
  const [elapsed, setElapsed] = useState(0);
  const [bars, setBars] = useState<number[]>(ZEROS);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const captureRef = useRef<DictationCapture | null>(null);
  const starting = useRef<{ cancelled: boolean } | null>(null);
  const session = useRef(0);
  const startedAt = useRef(0);
  const onTextRef = useRef(onText);
  const stopRef = useRef<() => void>(() => {});
  // A stop pressed while the session is still starting: it runs the moment the capture is ready, sending what was buffered.
  const stopWhenReady = useRef(false);

  useEffect(() => {
    onTextRef.current = onText;
  });
  useEffect(() => () => {
    if (starting.current) starting.current.cancelled = true;
    captureRef.current?.cancel();
  }, []);
  useEffect(() => {
    if (phase !== 'recording') return;
    const timer = window.setInterval(() => {
      const capture = captureRef.current;
      if (!capture) return;
      const ms = performance.now() - startedAt.current;
      setElapsed(ms);
      setBars((previous) => [...previous.slice(1), Math.min(1, capture.level() * 4)]);
      if (ms >= MAX_MS) stopRef.current();
    }, 100);
    return () => window.clearInterval(timer);
  }, [phase]);

  // The mic-only surface never applies the toggles' rewrite; the pill's toggles decide only where they are shown.
  const action: DictationAction = !showToggles ? 'none' : toggles.autoTranslate ? 'translate_en' : toggles.improve ? 'improve_grammar' : 'none';

  const start = async () => {
    const current = ++session.current;
    stopWhenReady.current = false;
    const attempt = { cancelled: false };
    starting.current = attempt;
    setPhase('recording');
    setElapsed(0);
    setBars(ZEROS);
    let capture: DictationCapture;
    try {
      capture = await starter();
    } catch {
      if (starting.current === attempt) starting.current = null;
      if (session.current === current) setPhase('idle');
      notify({ type: 'error', title: t('failed') });
      return;
    }
    if (starting.current === attempt) starting.current = null;
    // Esc or unmount while the session was starting: release what it just opened, with no text and no charge.
    if (attempt.cancelled) {
      capture.cancel();
      return;
    }
    captureRef.current = capture;
    startedAt.current = performance.now();
    if (stopWhenReady.current) { stopWhenReady.current = false; stopRef.current(); }
  };

  const stopAndSend = async () => {
    const capture = captureRef.current;
    if (!capture) {
      if (starting.current) stopWhenReady.current = true;
      return;
    }
    captureRef.current = null;
    const current = session.current;
    setPhase('loading');
    // A newer recording owns the pill now: this text still lands, the pill is left alone.
    const settle = () => { if (session.current === current) setPhase('idle'); };
    try {
      const text = await capture.stop(action);
      if (text !== '') onTextRef.current(text);
      else notify({ type: 'info', title: t('silent') });
    } catch {
      notify({ type: 'error', title: t('failed') });
    }
    settle();
  };
  // The timer's auto-stop calls the latest stop; assigned in an effect, never during render.
  useEffect(() => {
    stopRef.current = () => void stopAndSend();
  });

  const cancel = () => {
    if (starting.current) starting.current.cancelled = true;
    starting.current = null;
    const capture = captureRef.current;
    captureRef.current = null;
    capture?.cancel();
    setPhase('idle');
  };

  // The AI tools' shortcuts (the dictate chord here) are one document listener shared by every tool row.
  useEffect(() => installToolHotkeys(), []);

  const recording = phase === 'recording';
  const label = recording ? t('stop') : phase === 'loading' ? t('transcribing') : t('dictate');
  return (
    <Popover.Root open={recording} onOpenChange={(next, details) => { if (!next && details.reason === 'escape-key' && recording) cancel(); }}>
      <Hint label={`${label} (${DICTATE_KEYS})`} container={container}>
        <Button ref={buttonRef} variant="tool" aria-label={label} aria-keyshortcuts="Alt+Shift+Space Control+Shift+Space" data-composer-tool="dictate"
          disabled={disabled} data-busy={phase === 'loading' || undefined} data-recording={recording || undefined} className={recording ? styles.stopTool : undefined}
          onClick={() => (recording ? void stopAndSend() : phase === 'idle' ? void start() : undefined)}>
          {phase === 'loading' ? <AI_ICONS.busy className={aiStyles.spin} /> : recording ? <AI_ICONS.stop /> : <AI_ICONS.dictate />}
        </Button>
      </Hint>
      {recording ? (
        <Popover.Panel anchor={buttonRef} layer="sidebar" side="top" align="center" sideOffset={8} collisionPadding={gutter} initialFocus={false}
          className={styles.pill} data-dictation-pill data-bare={!showToggles || undefined} aria-label={t('dictate')} container={container} receivesPointer={receivesPointer}>
          <div className={styles.capsule}>
            <span className={styles.bars} aria-hidden="true">
              {bars.map((value, index) => <span key={index} className={styles.bar} style={{ transform: `scaleY(${0.15 + value * 0.85})` }} />)}
            </span>
            <span className={styles.timer} data-warn={elapsed >= WARN_MS || undefined}>{clock(elapsed)}</span>
            <Button variant="ghostDanger" size="icon24" iconOnly className={styles.stop} aria-label={t('stop')} onClick={() => void stopAndSend()}><span className={styles.stopSquare} /></Button>
          </div>
          {showToggles ? <div className={styles.toggles}>
            <Switch label={t('autoTranslate')} checked={toggles.autoTranslate} labelFirst onChange={(next) => setToggles({ ...toggles, autoTranslate: next })} />
            <Switch label={t('improve')} checked={toggles.autoTranslate || toggles.improve} disabled={toggles.autoTranslate} labelFirst onChange={(next) => setToggles({ ...toggles, improve: next })} />
          </div> : null}
        </Popover.Panel>
      ) : null}
    </Popover.Root>
  );
}
