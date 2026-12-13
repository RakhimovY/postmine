'use client';

import { useRef, useState, type PointerEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Heart, CircleX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { Card } from '@/lib/onboarding/types';
import styles from './onboarding.module.css';
const DECK_CLAMP_CHARS = 450;
export function WritingDnaCard({ card, busy, onVote }: { card: Card; busy: boolean; onVote: (postId: string, liked: boolean) => Promise<void> }) {
  const t = useTranslations('onboarding');
  const reader = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; startX: number; startY: number; x: number; y: number } | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0, dragging: false });
  const [expanded, setExpanded] = useState(false);
  const clamp = card.text.length > DECK_CLAMP_CHARS && !expanded;
  const [exiting, setExiting] = useState(false);
  const committed = useRef(false);
  const [voting, setVoting] = useState<boolean | null>(null);
  const submit = async (liked: boolean, swiped = false) => {
    if (busy || committed.current) return;
    committed.current = true;
    setVoting(liked);
    if (swiped && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setExiting(true);
      setOffset((current) => ({ ...current, x: window.innerWidth * (liked ? 1 : -1), dragging: false }));
    }
    try { await onVote(card.postId, liked); } finally {
      committed.current = false;
      setVoting(null);
      setExiting(false);
      setOffset({ x: 0, y: 0, dragging: false });
    }
  };
  const end = (event: PointerEvent<HTMLElement>, cancelled = false) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    drag.current = null;
    setOffset({ x: 0, y: 0, dragging: false });
    if (!cancelled && Math.abs(current.x) > Math.min(window.innerWidth * (window.innerWidth < 640 ? .2 : .25), 100)) submit(current.x > 0, true);
  };
  return <>
    <div className={styles.cardSlot}>
      <article className={`${styles.postCard} ${offset.dragging ? styles.dragging : ''}`} aria-busy={busy || undefined}
        style={{ transform: `translate(${offset.x}px, ${offset.y}px) rotate(${offset.x * .1}deg) scale(${offset.dragging ? 1.03 : 1})`, opacity: exiting ? 0 : offset.dragging ? Math.max(0, 1 - Math.abs(offset.x) / (typeof window === 'undefined' ? 1440 : window.innerWidth) / (typeof window !== 'undefined' && window.innerWidth < 640 ? .3 : .4) * .5) : 1 }}
        onPointerDown={(event) => {
          if (busy || committed.current || event.button !== 0 || (event.target as HTMLElement).closest('a, button')) return;
          const scroller = reader.current;
          // A native scrollbar drag reads the post; it must not capture or vote.
          if (scroller && event.target === scroller && event.clientX >= scroller.getBoundingClientRect().left + scroller.clientWidth) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, x: 0, y: 0 };
          setOffset({ x: 0, y: 0, dragging: true });
        }}
        onPointerMove={(event) => {
          const current = drag.current;
          if (!current || current.id !== event.pointerId) return;
          current.x = event.clientX - current.startX; current.y = event.clientY - current.startY;
          setOffset({ x: current.x, y: current.y, dragging: true });
        }} onPointerUp={(event) => end(event)} onPointerCancel={(event) => end(event, true)} onLostPointerCapture={(event) => end(event, true)}>
        <div ref={reader} className={styles.postReader} data-scrollbar="visible" tabIndex={0} aria-labelledby="onboarding-stage-title"><div className={styles.postCopy}>{clamp ? `${card.text.slice(0, DECK_CLAMP_CHARS).trimEnd()}…` : card.text}</div>{clamp && <Button variant="link" onClick={() => setExpanded(true)}>{t('more')}</Button>}</div>
        <span className={`${styles.stamp} ${styles.likeStamp}`} style={{ opacity: offset.x > 50 ? 1 : 0 }}>{t('likeStamp')}</span>
        <span className={`${styles.stamp} ${styles.passStamp}`} style={{ opacity: offset.x < -50 ? 1 : 0 }}>{t('passStamp')}</span>
      </article>
    </div>
    <div className={styles.swipeActions}>
      <Button variant="vote" tone="neutral" icon={<CircleX aria-hidden="true" />} disabled={busy} aria-busy={busy && voting === false || undefined} onClick={() => void submit(false)} aria-label={t('pass')}>{t('pass')}</Button>
      <Button variant="vote" tone="accent" icon={<Heart aria-hidden="true" />} disabled={busy} aria-busy={busy && voting === true || undefined} onClick={() => void submit(true)} aria-label={t('like')}>{t('like')}</Button>
    </div>
  </>;
}
