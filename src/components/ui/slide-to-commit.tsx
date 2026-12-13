'use client';

import { ArrowRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { Spinner } from './spinner';
import styles from './slide-to-commit.module.css';

type Props = {
  label: string;
  doneLabel: string;
  errorLabel: string;
  disabled: boolean;
  holdMs: 0;
  onConfirm: () => Promise<void>;
  onDone: () => void;
};

export function SlideToCommit({ label, doneLabel, errorLabel, disabled, onConfirm, onDone }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<'ready' | 'busy' | 'error' | 'done'>('ready');
  const [value, setValue] = useState(0);
  const [drag, setDrag] = useState<{ id: number; start: number; travel: number } | null>(null);
  const locked = disabled || phase !== 'ready';

  useEffect(() => {
    if (phase !== 'error') return;
    const timer = window.setTimeout(() => {
      setValue(0);
      setPhase('ready');
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const advance = useCallback(async (next: number) => {
    if (locked) return;
    setValue(Math.max(0, next));
    if (next !== 100) return;
    setPhase('busy');
    try {
      await onConfirm();
    } catch {
      setPhase('error');
      return;
    }
    setPhase('done');
    onDone();
  }, [locked, onConfirm, onDone]);

  function start(event: PointerEvent<HTMLDivElement>) {
    if (locked || drag || event.button !== 0 || event.isPrimary === false) return;
    const track = event.currentTarget;
    // Travel excludes the square grip and both insets.
    const travel = (track.parentElement!.clientWidth - (track.parentElement!.clientHeight || 56));
    if (travel <= 0) return;
    event.preventDefault();
    input.current?.focus();
    track.setPointerCapture(event.pointerId);
    setValue(0);
    setDrag({ id: event.pointerId, start: event.clientX, travel });
  }

  function reset() {
    setDrag(null);
    setValue(0);
  }

  if (disabled && drag) reset();

  useEffect(() => {
    if (!drag || locked) return;
    const { id, start, travel } = drag;
    function move(event: globalThis.PointerEvent) {
      if (event.pointerId === id) setValue(Math.max(0, Math.min(100, (event.clientX - start) / travel * 100)));
    }
    function finish(event: globalThis.PointerEvent) {
      if (event.pointerId !== id) return;
      setDrag(null);
      void advance(event.type === 'pointerup' && event.clientX - start >= travel ? 100 : 0);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', reset);
    };
  }, [drag, locked, advance]);

  const message = phase === 'done' ? doneLabel : phase === 'error' ? errorLabel : '';
  return (
    <div className={styles.root} data-phase={phase}>
      <div className={styles.track} onPointerDown={start} data-dragging={!!drag}>
        <input ref={input} type="range" min={0} max={100} step={10} value={value}
          aria-label={label} aria-valuenow={Math.floor(value)} aria-disabled={locked}
          disabled={disabled} aria-busy={phase === 'busy' || undefined}
          onChange={event => { if (!drag) void advance(event.currentTarget.valueAsNumber); }}
          onBlur={() => { if (!locked) reset(); }}
          onKeyDown={event => {
            const targets: Record<string, number> = {
              Enter: 100, ' ': 100, End: 100, Home: 0,
              ArrowRight: value + 10, ArrowUp: value + 10,
              ArrowLeft: value - 10, ArrowDown: value - 10,
            };
            if (!(event.key in targets)) return;
            event.preventDefault();
            if (!event.repeat && !drag) void advance(targets[event.key]);
          }} />
        <span aria-hidden="true">{phase === 'ready' && label}</span>
        <span className={styles.fill} style={{ width: `calc(var(--grip) + (100% - var(--grip)) * ${value / 100})` }}>
          {phase === 'ready' && <ArrowRight aria-hidden="true" />}
          {phase === 'busy' && <Spinner />}
          <span aria-live="polite">{message}</span>
        </span>
      </div>
    </div>
  );
}
