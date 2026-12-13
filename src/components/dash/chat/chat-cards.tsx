'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { authorOf, GeneratedPostCard } from '@/components/dash/post-studio/generated-post-card';
import { useComposerIdentity } from '@/components/dash/composer/composer-surface';
import { notify } from '@/lib/toast';
import { ChatDraftCard } from './chat-draft-cards';
import { ReadPostCards, type ReadPost } from './chat-post-cards';
import { PlanCalendar } from './chat-plan-calendar';
import { ChatAnalyticsTiles } from './chat-analytics-tiles';
import { ChatCreditsBlock } from './chat-credits-block';
import { confirmChatCard, confirmToolOf, type ChatCard } from './chat-stream';
import styles from './chat.module.css';

/** The count of the card's list (changes, posts or slots), when its result has one. */
function itemCount(result: Record<string, unknown>): number | null {
  for (const key of ['changes', 'posts', 'slots', 'items']) {
    const value = result[key];
    if (Array.isArray(value)) return value.length;
  }
  return null;
}

/** A Context change: each field's value before and after, so the user sees what Confirm applies. */
type ContextChange = { field: string; before: unknown; after: unknown };
function contextChangesOf(result: Record<string, unknown>): ContextChange[] | null {
  const changes = result.changes;
  if (!Array.isArray(changes) || !changes.every((change) => typeof change === 'object' && change !== null && 'field' in change && 'after' in change)) return null;
  return changes as ContextChange[];
}

/** A Queue slot change: the new weekly rows, and the scheduled posts that move, each with its old and new time. */
type SlotRow = { time: string; days: boolean[] };
type SlotMove = { post_id: string; from: string; to: string };
function slotsOf(result: Record<string, unknown>): { rows: SlotRow[]; moved: SlotMove[]; timeZone: string } | null {
  if (!Array.isArray(result.rows) || typeof result.timeZone !== 'string') return null;
  return { rows: result.rows as SlotRow[], moved: Array.isArray(result.moved) ? result.moved as SlotMove[] : [], timeZone: result.timeZone };
}

/** A schedule preview's rows: each post with its full text, its time when it can be placed, or why it cannot. */
type ScheduleRow = { post_id: string; ok?: boolean; text?: string; label?: string; at?: string; message?: string };
function scheduleRowsOf(result: Record<string, unknown>): ScheduleRow[] | null {
  const items = result.items;
  if (!Array.isArray(items) || !items.every((item) => typeof item === 'object' && item !== null && 'post_id' in item)) return null;
  return items as ScheduleRow[];
}

/** One scheduled post: the feed's post card with its time next to the handle. A post that cannot be placed says why under it. */
function ScheduledPost({ row }: { row: ScheduleRow }) {
  const author = authorOf(useComposerIdentity());
  const [now] = useState(() => Date.now());
  return <div data-chat-post={row.post_id}>
    <GeneratedPostCard id={row.post_id} text={row.text ?? ''} now={now} author={author} timeLabel={row.ok === false ? null : row.label ?? null} fullText />
    {row.ok === false && row.message ? <p className={styles.caption} data-chat-schedule-failed>{row.message}</p> : null}
  </div>;
}

function ContextChanges({ changes }: { changes: ContextChange[] }) {
  const t = useTranslations('chatPanel');
  const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '') || t('cards.empty');
  return <dl className={styles.changes} data-chat-context-changes>
    {changes.map((change, index) => <div key={index}>
      <dt>{t.has(`cards.fields.${change.field}`) ? t(`cards.fields.${change.field}`) : change.field}</dt>
      <dd><span>{text(change.before)}</span> <span className={styles.changeAfter}>{text(change.after)}</span></dd>
    </div>)}
  </dl>;
}

function QueueSlots({ slots }: { slots: { rows: SlotRow[]; moved: SlotMove[]; timeZone: string } }) {
  const t = useTranslations('chatPanel');
  const locale = useLocale();
  // 4 January 2026 is a Sunday: the seven days, Sunday first, as the slot rows index them.
  const dayName = (index: number) => new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 0, 4 + index)));
  const when = (iso: string) => new Intl.DateTimeFormat(locale, { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: slots.timeZone })
    .format(new Date(iso));
  return <div data-chat-queue-slots>
    <ul className={styles.slotRows}>
      {slots.rows.map((row) => <li key={row.time}><strong>{row.time}</strong> {row.days.flatMap((on, index) => on ? [dayName(index)] : []).join(' ')}</li>)}
    </ul>
    <p className={styles.caption}>{slots.moved.length === 0 ? t('cards.noMoves') : t('cards.movedPosts', { count: slots.moved.length })}</p>
    {slots.moved.map((move) => <p key={move.post_id} className={styles.caption}>{when(move.from)} to {when(move.to)}</p>)}
  </div>;
}

/** A preview card and its next-step chip share the same confirm and failure notice. */
export function useConfirmChatCard() {
  const t = useTranslations('chatPanel');
  const composerToast = useTranslations('dashboard.composer.toast');
  return async (input: Parameters<typeof confirmChatCard>[0]) => {
    const outcome = await confirmChatCard(input).catch(() => ({ ok: false as const, error: 'network' }));
    if (!outcome.ok) notify({ type: 'error', title: outcome.error === 'x_send_disabled' ? composerToast('xSendDisabled') : t('toast.confirmFailed') });
    return outcome.ok;
  };
}

/**
 * A preview card from a tool. Its confirm action is enabled only once the answer is saved (`actionable`): the stream's
 * `data-done` with saved, or a stored thread. Confirming runs the card's confirm tool with its token; a failure is a toast.
 */
export function ChatCardView({ card, threadId, actionable }: { card: ChatCard; threadId: string; actionable: boolean }) {
  const t = useTranslations('chatPanel');
  const confirmCard = useConfirmChatCard();
  const [state, setState] = useState<'idle' | 'confirming' | 'confirmed'>('idle');
  const tool = confirmToolOf(card);
  const token = typeof card.result.token === 'string' ? card.result.token : null;
  const count = itemCount(card.result);
  const rows = scheduleRowsOf(card.result);
  const titleKey = `cards.${card.tool}`;

  async function confirm() {
    if (!tool || !token) return;
    setState('confirming');
    const confirmed = await confirmCard({ threadId, tool, token });
    setState(confirmed ? 'confirmed' : 'idle');
  }

  // A schedule preview's button schedules every post it placed: "Schedule all N".
  const placedCount = rows ? rows.filter((row) => row.ok !== false).length : 0;
  const confirmLabel = state === 'confirmed' ? t('confirmed') : tool === 'schedule_confirm' ? t('scheduleAll', { count: placedCount }) : t('confirm');
  const confirmButton = tool && token ? (
    <Button type="button" size="S" variant="primary" disabled={!actionable || state !== 'idle'} loading={state === 'confirming'}
      data-chat-confirm onClick={() => void confirm()}>
      {confirmLabel}
    </Button>
  ) : null;

  // The analytics tiles of the period an answer is about, and the account's credits block.
  if (card.result.show === 'analytics') return <ChatAnalyticsTiles period={String(card.result.period ?? '30d')} />;
  if (card.result.show === 'credits') return <ChatCreditsBlock read={card.result.snapshot as Parameters<typeof ChatCreditsBlock>[0]['read']} />;

  // A post moved back to drafts: once confirmed, the post shows as its Drafts card, with the Drafts footer.
  if (state === 'confirmed' && card.tool === 'unschedule_preview' && typeof card.result.post_id === 'string') return <ChatDraftCard
    id={card.result.post_id} actionable={actionable} fallback={<p className={styles.caption}>{t('confirmed')}</p>} />;

  // A preview of one post's text (an edit, or moving a post back to drafts): that post as the feed's card, with Confirm under it.
  if (typeof card.result.text === 'string' && typeof card.result.post_id === 'string') return <section className={styles.scheduleCards}
    data-chat-card={card.tool}>
    <p className={styles.caption}>{t.has(titleKey) ? t(titleKey) : card.tool}</p>
    <ScheduledPost row={{ post_id: card.result.post_id, ok: true, text: card.result.text }} />
    {confirmButton}
  </section>;

  // An action preview shows its summary lines (what Confirm applies) next to its Confirm button.
  if (Array.isArray(card.result.summary)) return <article className={styles.card} data-chat-card={card.tool}>
    <h3 className={styles.cardTitle}>{t.has(titleKey) ? t(titleKey) : card.tool}</h3>
    {card.result.summary.map((line, index) => <p key={index} className={styles.caption}>{String(line)}</p>)}
    {Array.isArray(card.result.posts) ? <ReadPostCards posts={card.result.posts as ReadPost[]} author={null} actionable={actionable} /> : null}
    {confirmButton}
  </article>;

  // A Context or Queue-slot preview shows what Confirm changes, before and after, next to its Confirm button.
  const changes = contextChangesOf(card.result);
  const slots = slotsOf(card.result);
  if (changes || slots) return <article className={styles.card} data-chat-card={card.tool}>
    <h3 className={styles.cardTitle}>{t.has(titleKey) ? t(titleKey) : card.tool}</h3>
    {changes ? <ContextChanges changes={changes} /> : null}
    {slots ? <QueueSlots slots={slots} /> : null}
    {confirmButton}
  </article>;

  // A schedule preview is its posts as the feed's cards. Its Confirm is the next-step chip above the input, not a button here.
  if (rows) return <section className={styles.scheduleCards} data-chat-card={card.tool} data-chat-schedule-rows>
    <PlanCalendar rows={rows} timeZone={typeof card.result.timeZone === 'string' ? card.result.timeZone : 'UTC'} />
  </section>;

  return <article className={styles.card} data-chat-card={card.tool}>
    <h3 className={styles.cardTitle}>{t.has(titleKey) ? t(titleKey) : card.tool}</h3>
    {count === null ? null : <p className={styles.caption}>{t('itemCount', { count })}</p>}
    {confirmButton}
  </article>;
}
