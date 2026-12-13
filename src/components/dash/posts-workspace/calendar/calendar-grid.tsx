'use client';




import { Popover } from '@base-ui/react/popover';
import { Check, GripVertical, Square } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { IconXLogo } from '@/components/app/icons';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';

import { fadeState, loadingFadeClassName, usePendingDecoration } from '@/components/dash/posts-workspace/shared/loading-states';
import { planIsDraggable, planDayKey, planDisplayKind, planTimeLabel } from './plan-display';
import { PLAN_DRAG_TYPE } from './plan-drag';
import type { PlanView } from './schedule-contract';

import styles from './calendar.module.css';

export type CalendarMode = 'month' | 'week';

export type CalendarGridLabels = {
  month: string;
  week: string;
  monthPicker: string;
  more: (count: number) => string;
  dayAria: (day: string, count: number) => string;
  stripAria: (time: string, kind: string, status: string) => string;
  kinds: Record<'post' | 'thread' | 'reply', string>;
  statuses: Record<'draft' | 'scheduled' | 'publishing' | 'published' | 'needsAttention', string>;
  years: string;
  months: readonly string[];
};

const DAY_MS = 86_400_000;

const utcOf = (dayKey: string) => new Date(`${dayKey}T00:00:00Z`);
const keyOf = (date: Date) => date.toISOString().slice(0, 10);
const shiftDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);
/** Monday-first column index, matching the accepted seven-column layout. */
const columnOf = (date: Date) => (date.getUTCDay() + 6) % 7;

function monthGridDays(anchorKey: string): readonly string[] {
  const anchor = utcOf(anchorKey);
  const firstOfMonth = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1));
  const start = shiftDays(firstOfMonth, -columnOf(firstOfMonth));
  const lastOfMonth = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, 0));
  const end = shiftDays(lastOfMonth, 6 - columnOf(lastOfMonth));
  const days: string[] = [];
  for (let cursor = start; cursor <= end; cursor = shiftDays(cursor, 1)) days.push(keyOf(cursor));
  return days;
}

function weekGridDays(anchorKey: string): readonly string[] {
  const start = shiftDays(utcOf(anchorKey), -columnOf(utcOf(anchorKey)));
  return Array.from({ length: 7 }, (_, offset) => keyOf(shiftDays(start, offset)));
}

/**
 * Which day columns actually overflow their fixed week height. Measured, never guessed from a strip
 * count, so a short day never shows a phantom fade. Mirrors the repo's existing clamp-measurement
 * pattern in the shared post-card parts.
 */
function useOverflowingDays(dependency: unknown): {
  register: (dayKey: string) => (node: HTMLElement | null) => void;
  overflowing: Readonly<Record<string, boolean>>;
} {
  const nodes = useRef(new Map<string, HTMLElement>());
  const [overflowing, setOverflowing] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const measure = () => {
      const next: Record<string, boolean> = {};
      for (const [dayKey, node] of nodes.current) next[dayKey] = node.scrollHeight > node.clientHeight + 1;
      setOverflowing((current) => {
        const changed = Object.keys(next).some((dayKey) => current[dayKey] !== next[dayKey])
          || Object.keys(current).length !== Object.keys(next).length;
        return changed ? next : current;
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const node of nodes.current.values()) observer.observe(node);
    return () => observer.disconnect();
  }, [dependency]);

  return {
    overflowing,
    register: (dayKey: string) => (node: HTMLElement | null) => {
      if (node) nodes.current.set(dayKey, node);
      else nodes.current.delete(dayKey);
    },
  };
}

export function CalendarGrid({
  mode,
  loading = false,
  selectedDay,
  todayDay,
  plans,
  labels,
  locale,
  isPhone = false,
  onSelectDay,
  onSelectMode,
  onOpenPlan,
  onMovePlan,
  renderEmptySlots,
  selecting = false,
  selectedPostIds,
}: {
  mode: CalendarMode;
  loading?: boolean;
  selectedDay: string;
  todayDay: string;
  plans: readonly PlanView[];
  labels: CalendarGridLabels;
  locale: string;
  isPhone?: boolean;
  onSelectDay: (dayKey: string) => void;
  onSelectMode: (mode: CalendarMode) => void;
  onOpenPlan: (plan: PlanView) => void;
  /** A drop keeps the plan's wall-clock time and only moves its day. */
  onMovePlan?: (plan: PlanView, dayKey: string) => void;
  /** Queue-only extensions leave the existing Calendar consumers unchanged. */
  renderEmptySlots?: (dayKey: string) => ReactNode;
  selecting?: boolean;
  selectedPostIds?: ReadonlySet<string>;
}) {
  

  const cellPlaceholder = usePendingDecoration({ pending: loading, operationId: `calendar-grid:${mode}:${selectedDay}` });
  const days = useMemo(
    () => (mode === 'month' ? monthGridDays(selectedDay) : weekGridDays(selectedDay)),
    [mode, selectedDay],
  );
  const byDay = useMemo(() => {
    const grouped = new Map<string, PlanView[]>();
    for (const plan of plans) {
      const dayKey = planDayKey(plan.instantUtc, plan.displayTimezone);
      const bucket = grouped.get(dayKey);
      if (bucket) bucket.push(plan);
      else grouped.set(dayKey, [plan]);
    }
    for (const bucket of grouped.values()) bucket.sort((left, right) => left.instantUtc.localeCompare(right.instantUtc));
    return grouped;
  }, [plans]);
  const { register, overflowing } = useOverflowingDays(`${mode}:${days.join()}:${plans.length}`);
  const [dragPlanId, setDragPlanId] = useState<string | null>(null);

  const stripLimit = mode === 'week' ? Number.POSITIVE_INFINITY : isPhone ? 4 : 2;
  const anchorMonth = utcOf(selectedDay);
  const weekdayNames = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
    return weekGridDays('2026-01-05').map((dayKey) => formatter.format(utcOf(dayKey)));
  }, [locale]);
  const monthTitle = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(anchorMonth),
    [anchorMonth, locale],
  );
  const years = useMemo(() => {
    const current = anchorMonth.getUTCFullYear();
    return [current - 1, current, current + 1];
  }, [anchorMonth]);

  return (
    <>
      <div className={styles.head}>
        <Popover.Root>
          <Popover.Trigger className={styles.monthTrigger} aria-label={labels.monthPicker} data-calendar-month-trigger>
            {monthTitle}
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner
              side="bottom"
              align="start"
              sideOffset={8}
              collisionPadding={12}
              

              className={styles.popupLayer}
              data-sheet-popup=""
            >
              <Popover.Popup className={styles.popover} data-calendar-month-picker>
                <Popover.Arrow />
                <div className={styles.popoverRow}>
                  <span className={styles.popoverLabel}>{labels.years}</span>
                  <span className={styles.popoverTime}>
                    {years.map((year) => (
                      <button
                        key={year}
                        type="button"
                        className="btn btn-sm btn-ghost"
                        aria-pressed={year === anchorMonth.getUTCFullYear()}
                        onClick={() => onSelectDay(keyOf(new Date(Date.UTC(year, anchorMonth.getUTCMonth(), 1))))}
                      >
                        {year}
                      </button>
                    ))}
                  </span>
                </div>
                <div className={styles.monthOptions} data-calendar-month-options>
                  {labels.months.map((monthName, monthIndex) => (
                    <button
                      key={monthName}
                      type="button"
                      className="btn btn-sm btn-ghost"
                      aria-pressed={monthIndex === anchorMonth.getUTCMonth()}
                      onClick={() => onSelectDay(keyOf(new Date(Date.UTC(anchorMonth.getUTCFullYear(), monthIndex, 1))))}
                    >
                      {monthName}
                    </button>
                  ))}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>

        <SegmentedToggle
          size="M"
          className={styles.modes}
          ariaLabel={`${labels.month} / ${labels.week}`}
          value={mode}
          onChange={onSelectMode}
          options={[{ value: 'month', label: labels.month }, { value: 'week', label: labels.week }]}
        />
      </div>

      <div className={styles.gridViewport} data-calendar-viewport={mode}>
      <div className={styles.weekdays} aria-hidden>
        {weekdayNames.map((name) => <span key={name}>{name}</span>)}
      </div>

      <div className={styles.grid} data-calendar-view={mode}>
        {days.map((dayKey, index) => {
          const dayPlans = byDay.get(dayKey) ?? [];
          const visible = dayPlans.slice(0, stripLimit === Number.POSITIVE_INFINITY ? dayPlans.length : stripLimit);
          const hidden = dayPlans.length - visible.length;
          const outside = mode === 'month' && utcOf(dayKey).getUTCMonth() !== anchorMonth.getUTCMonth();
          return (
            <div
              key={`${mode}:${dayKey}`}
              style={{ animationDelay: `${index * 6}ms` }}
              className={`${styles.day} pm-appear`}
              

              role="button"
              tabIndex={0}
              aria-label={labels.dayAria(dayKey, dayPlans.length)}
              aria-current={dayKey === selectedDay ? 'date' : undefined}
              data-calendar-day={dayKey}
              data-day-selected={dayKey === selectedDay ? 'true' : undefined}
              data-day-outside={outside ? 'true' : undefined}
              onClick={() => onSelectDay(dayKey)}
              onKeyDown={(event) => {
                /*
                 * ONLY the cell's own keystrokes select the day. A chip or the overflow control
                 * inside it is a real button that activates itself on Enter and Space; without
                 * this guard their keystrokes bubbled here and the cell swallowed the activation
                 * with `preventDefault()`, selecting the day instead of running the action.
                 */
                if (event.target !== event.currentTarget) return;
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                onSelectDay(dayKey);
              }}
              /*
               * A day accepts a plan dragged from a chip OR from the card's own handle below the
               * grid: the chip carries its id in component state, the card in the drag payload, so
               * one drop path reschedules either without the two knowing about each other.
               */
              onDragOver={(event) => {
                if (!onMovePlan) return;
                if (dragPlanId || event.dataTransfer.types.includes(PLAN_DRAG_TYPE)) event.preventDefault();
              }}
              onDrop={(event) => {
                if (!onMovePlan) return;
                event.preventDefault();
                const draggedId = dragPlanId ?? event.dataTransfer.getData(PLAN_DRAG_TYPE);
                const moved = plans.find((plan) => plan.planId === draggedId);
                setDragPlanId(null);
                if (moved && planIsDraggable(moved) && planDayKey(moved.instantUtc, moved.displayTimezone) !== dayKey) onMovePlan(moved, dayKey);
              }}
            >
              <span className={styles.dayHead}>
                <span className={styles.dayNumber} data-today={dayKey === todayDay ? 'true' : undefined}>
                  {utcOf(dayKey).getUTCDate()}
                </span>
              </span>
              <div className={styles.dayStrips} ref={register(dayKey)}>
                {cellPlaceholder.mounted ? <span className={`skel ${styles.cellSkeleton} ${loadingFadeClassName}`} data-loading-fade={fadeState(cellPlaceholder)} aria-hidden /> : null}
              {visible.map((plan) => {
                  const kind = planDisplayKind(plan);
                  const time = planTimeLabel(plan.instantUtc, plan.displayTimezone);
                  const statusKey = plan.status === 'NeedsAttention' ? 'needsAttention' : plan.status.toLowerCase() as keyof typeof labels.statuses;
                  return (
                    <button
                      key={plan.planId}
                      type="button"
                      className={styles.strip}
                      data-plan-strip={plan.planId}
                      data-plan-kind={kind}
                      data-plan-status={statusKey}
                      aria-pressed={selecting ? Boolean(selectedPostIds?.has(plan.postId)) : undefined}
                      draggable={Boolean(onMovePlan) && planIsDraggable(plan)}
                      onDragStart={(event) => {
                        setDragPlanId(plan.planId);
                        event.dataTransfer.setData(PLAN_DRAG_TYPE, plan.planId);
                      }}
                      onDragEnd={() => setDragPlanId(null)}
                      aria-label={labels.stripAria(time, labels.kinds[kind], labels.statuses[statusKey])}
                      // A chip opens its OWN plan. The key handler cancels the native activation so
                      // Enter and Space each run the chip's action exactly once, and both handlers
                      // stop the event before the day cell behind the chip can select the day.
                      onClick={(event) => { event.stopPropagation(); onOpenPlan(plan); }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        event.stopPropagation();
                        onOpenPlan(plan);
                      }}
                    >
                      {
}
                      <span className={styles.stripTop}>
                        {selecting ? (selectedPostIds?.has(plan.postId) ? <Check size={12} aria-hidden /> : <Square size={12} aria-hidden />) : null}
                        <span className={styles.stripTime} data-strip-time>{time}</span>
                        <span className={styles.stripGlyph} data-strip-platform="x">
                          <IconXLogo size={10} />
                        </span>
                        {/* Canon `.pc-chip-top [data-pc-grab]`: the drag affordance of a chip that
                            can be rescheduled, hidden in the month grid exactly as the mock hides
                            it there. The chip itself remains the drag source. */}
                        {onMovePlan && planIsDraggable(plan) ? (
                          <span className={styles.stripGrab} data-strip-grab aria-hidden>
                            <GripVertical size={11} />
                          </span>
                        ) : null}
                      </span>
                      <span className={styles.stripText} data-strip-title>{plan.content}</span>
                    </button>
                  );
                })}
                {renderEmptySlots?.(dayKey)}
                {mode === 'week' && overflowing[dayKey] ? <span className={styles.dayScrollFade} aria-hidden /> : null}
              </div>
              {hidden > 0 ? (
                <button
                  type="button"
                  className={styles.more}
                  data-calendar-more={dayKey}
                  onClick={(event) => { event.stopPropagation(); onOpenPlan(dayPlans[0]); }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return;
                    event.preventDefault();
                    event.stopPropagation();
                    onOpenPlan(dayPlans[0]);
                  }}
                >
                  {labels.more(hidden)}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      </div>
    </>
  );
}
