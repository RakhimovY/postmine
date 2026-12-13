import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';




export const SPEND_REPORT_TOP_USERS = 10;
/** Below PostgREST's default 1000-row cap, so a short page always means the end. */
const PAGE_SIZE = 500;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class SpendReportError extends Error {
  constructor(stage: string) {
    super(`spend_report_read_failed:${stage}`);
    this.name = 'SpendReportError';
  }
}

export interface SpendTotals {
  calls: number;
  failedCalls: number;
  units: number;
  /** Sum of priced calls only. An unpriced call adds nothing here and is counted in unpricedCalls. */
  costUsd: number;
  unpricedCalls: number;
}

export interface SpendKeyedRow extends SpendTotals {
  key: string;
}

export interface SpendUserRow extends SpendTotals {
  userId: string;
  /** The account email when the account exists, else the bare uuid. */
  label: string;
}

export interface SpendBreakdown {
  totals: SpendTotals;
  byProvider: SpendKeyedRow[];
  byOperation: SpendKeyedRow[];
  byFeature: SpendKeyedRow[];
  topUsers: SpendUserRow[];
  unattributed: SpendTotals;
}

export type SpendWindow<T> = { ready: true; value: T } | { ready: false };

export interface SpendWeekOverWeek {
  /** Cost of the last 7 complete days (day-7..day-1). */
  currentUsd: number;
  /** Cost of the 7 days before them (day-14..day-8). */
  previousUsd: number;
  absoluteUsd: number;
  /** null when the earlier week costs 0: rendered as "n/a". */
  percent: number | null;
}

export interface SpendReport {
  day: string;
  /** Today from raw rows only: never waits on, or reads, the rollup. */
  today: SpendBreakdown;
  /** The 7 days ending on `day`: today from raw rows, the 6 earlier days from the rollup. */
  week: SpendWindow<SpendBreakdown>;
  weekOverWeek: SpendWindow<SpendWeekOverWeek>;
}

/** One ledger row in the common shape of raw events, raw X reservations and rolled-up groups. */
interface Fact {
  day: string;
  userId: string | null;
  provider: string;
  operation: string;
  feature: string;
  calls: number;
  failedCalls: number;
  units: number;
  costUsd: number | null;
  unpricedCalls: number;
}

type Readiness = 'sealed' | 'empty' | 'unready';

interface ReadError { message: string }
type PageResult<T> = PromiseLike<{ data: T[] | null; error: ReadError | null }>;

interface EventRow {
  day: string;
  provider: string;
  operation: string;
  feature: string;
  outcome: string;
  units: number | null;
  cost_usd: number | null;
  attributed_user_id: string | null;
}

interface XUsageRow {
  day: string;
  provider: string;
  op: string;
  feature: string;
  outcome: string;
  estimated_credits: number;
  rows_returned: number;
  cost_usd: number | null;
  attributed_user_id: string | null;
}

interface RollupRow {
  day: string;
  user_id: string | null;
  provider: string;
  operation: string;
  feature: string;
  calls: number;
  failed_calls: number;
  units: number | null;
  cost_usd: number | null;
  unpriced_calls: number;
}

function shiftDay(day: string, offset: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/** Every day from `from` to `to` inclusive, oldest first. */
function daysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to; day = shiftDay(day, 1)) days.push(day);
  return days;
}

function emptyTotals(): SpendTotals {
  return { calls: 0, failedCalls: 0, units: 0, costUsd: 0, unpricedCalls: 0 };
}

function addFact(totals: SpendTotals, fact: Fact): void {
  totals.calls += fact.calls;
  totals.failedCalls += fact.failedCalls;
  totals.units += fact.units;
  totals.costUsd += fact.costUsd ?? 0;
  totals.unpricedCalls += fact.unpricedCalls;
}

function totalsOf(facts: Fact[]): SpendTotals {
  const totals = emptyTotals();
  for (const fact of facts) addFact(totals, fact);
  return totals;
}

/** Totals per key for facts that have a key; facts whose key is null are left out. */
function groupBy(facts: Fact[], keyOf: (fact: Fact) => string | null): Map<string, SpendTotals> {
  const groups = new Map<string, SpendTotals>();
  for (const fact of facts) {
    const key = keyOf(fact);
    if (key === null) continue;
    const totals = groups.get(key) ?? emptyTotals();
    addFact(totals, fact);
    groups.set(key, totals);
  }
  return groups;
}

/** Costliest first; ties by calls, then key, so the order is deterministic. */
function sortedRows(groups: Map<string, SpendTotals>): SpendKeyedRow[] {
  return [...groups.entries()]
    .map(([key, totals]) => ({ key, ...totals }))
    .sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls || a.key.localeCompare(b.key));
}

async function readAll<T>(page: (from: number, to: number) => PageResult<T>, stage: string): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) throw new SpendReportError(stage);
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
}

/** Today's raw rows, mapped with the rollup's rules: X units are credits (twitterapi) or rows returned. */
async function readTodayFacts(admin: SupabaseClient, day: string): Promise<Fact[]> {
  const events = await readAll<EventRow>((from, to) => admin.from('spend_events')
    .select('day,provider,operation,feature,outcome,units,cost_usd,attributed_user_id')
    .eq('day', day).order('id').range(from, to), 'today_events');
  const usage = await readAll<XUsageRow>((from, to) => admin.from('x_api_usage')
    .select('day,provider,op,feature,outcome,estimated_credits,rows_returned,cost_usd,attributed_user_id')
    .eq('day', day).order('id').range(from, to), 'today_x_usage');
  const eventFacts: Fact[] = events.map((row) => ({
    day: row.day,
    userId: row.attributed_user_id,
    provider: row.provider,
    operation: row.operation,
    feature: row.feature,
    calls: 1,
    failedCalls: row.outcome === 'failed' ? 1 : 0,
    units: row.units ?? 0,
    costUsd: row.cost_usd,
    unpricedCalls: row.cost_usd === null ? 1 : 0,
  }));
  const usageFacts: Fact[] = usage.map((row) => ({
    day: row.day,
    userId: row.attributed_user_id,
    provider: row.provider,
    operation: row.op,
    feature: row.feature,
    calls: 1,
    failedCalls: row.outcome === 'failed' ? 1 : 0,
    units: row.provider === 'twitterapi' ? row.estimated_credits : row.rows_returned,
    costUsd: row.cost_usd,
    unpricedCalls: row.cost_usd === null ? 1 : 0,
  }));
  return [...eventFacts, ...usageFacts];
}

/** Sealed rollup rows for [from, to]; the caller reads this only after the window is verified ready. */
async function readRollupFacts(admin: SupabaseClient, from: string, to: string): Promise<Fact[]> {
  const rows = await readAll<RollupRow>((pageFrom, pageTo) => admin.from('spend_daily')
    .select('day,user_id,provider,operation,feature,calls,failed_calls,units,cost_usd,unpriced_calls')
    .gte('day', from).lte('day', to)
    .order('day').order('provider').order('operation').order('feature')
    .order('user_id', { ascending: true, nullsFirst: true })
    .range(pageFrom, pageTo), 'rollup');
  return rows.map((row) => ({
    day: row.day,
    userId: row.user_id,
    provider: row.provider,
    operation: row.operation,
    feature: row.feature,
    calls: Number(row.calls),
    failedCalls: Number(row.failed_calls),
    units: Number(row.units ?? 0),
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    unpricedCalls: Number(row.unpriced_calls),
  }));
}

/**
 * Readiness of each day in [from, to]: a marker means sealed; no marker and no raw row means empty; no
 * marker with a raw row means the nightly rollup has not sealed that spend yet.
 */
async function readReadiness(admin: SupabaseClient, from: string, to: string): Promise<Map<string, Readiness>> {
  const markers = await readAll<{ day: string }>((pageFrom, pageTo) => admin.from('spend_rollup_days')
    .select('day').gte('day', from).lte('day', to).order('day').range(pageFrom, pageTo), 'markers');
  const sealed = new Set(markers.map((row) => row.day));
  const readiness = new Map<string, Readiness>();
  const unmarked = daysBetween(from, to).filter((day) => !sealed.has(day));
  for (const day of sealed) readiness.set(day, 'sealed');
  const probes = await Promise.all(unmarked.map(async (day) => {
    const [event, usage] = await Promise.all([
      admin.from('spend_events').select('id').eq('day', day).limit(1),
      admin.from('x_api_usage').select('id').eq('day', day).limit(1),
    ]);
    if (event.error || usage.error) throw new SpendReportError('readiness');
    return { day, hasRaw: (event.data ?? []).length > 0 || (usage.data ?? []).length > 0 };
  }));
  for (const { day, hasRaw } of probes) readiness.set(day, hasRaw ? 'unready' : 'empty');
  return readiness;
}

function windowReady(readiness: Map<string, Readiness>, from: string, to: string): boolean {
  return daysBetween(from, to).every((day) => readiness.get(day) !== 'unready');
}

/** Top users by cost, attributed only. Labels are added after this, for these ids alone. */
function topUserTotals(facts: Fact[]): Array<SpendTotals & { userId: string }> {
  const byUser = groupBy(facts, (fact) => fact.userId);
  return [...byUser.entries()]
    .map(([userId, totals]) => ({ userId, ...totals }))
    .sort((a, b) => b.costUsd - a.costUsd || b.calls - a.calls || a.userId.localeCompare(b.userId))
    .slice(0, SPEND_REPORT_TOP_USERS);
}

/**
 * Labels for the given ids: the account email when the account exists, else the uuid. Only a verified
 * missing account (GoTrue user_not_found or 404) or an account without an email falls back to the uuid.
 * Any other lookup failure is a read failure: it throws, so the page shows its error state, never a
 * uuid label for an account that exists.
 */
async function readUserLabels(admin: SupabaseClient, userIds: string[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  await Promise.all(userIds.map(async (userId) => {
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (error && error.code !== 'user_not_found' && error.status !== 404) throw new SpendReportError('user_label');
    labels.set(userId, data?.user?.email ?? userId);
  }));
  return labels;
}

function labelled(rows: Array<SpendTotals & { userId: string }>, labels: Map<string, string>): SpendUserRow[] {
  return rows.map((row) => ({ ...row, label: labels.get(row.userId) ?? row.userId }));
}

function breakdownOf(facts: Fact[], topUsers: SpendUserRow[]): SpendBreakdown {
  return {
    totals: totalsOf(facts),
    byProvider: sortedRows(groupBy(facts, (fact) => fact.provider)),
    byOperation: sortedRows(groupBy(facts, (fact) => fact.operation)),
    byFeature: sortedRows(groupBy(facts, (fact) => fact.feature)),
    topUsers,
    unattributed: totalsOf(facts.filter((fact) => fact.userId === null)),
  };
}

 
export async function readSpendReportDay(admin: SupabaseClient): Promise<string> {
  const { data, error } = await admin.rpc('spend_report_day');
  if (error || typeof data !== 'string' || !DAY.test(data)) throw new SpendReportError('report_day');
  return data;
}

/**
 * One report for `day` (YYYY-MM-DD, UTC). Read-only: never runs the rollup and never aggregates earlier
 * days from raw rows. Any ledger or account-lookup read failure throws SpendReportError; the caller shows
 * the error state.
 */
export async function readSpendReport(admin: SupabaseClient, day: string): Promise<SpendReport> {
  if (!DAY.test(day)) throw new SpendReportError('day');
  const todayFacts = await readTodayFacts(admin, day);
  const readiness = await readReadiness(admin, shiftDay(day, -14), shiftDay(day, -1));
  const weekReady = windowReady(readiness, shiftDay(day, -6), shiftDay(day, -1));
  const weekOverWeekReady = windowReady(readiness, shiftDay(day, -14), shiftDay(day, -1));
  // The 14-day range is read once; it is needed only when the 7-day window is ready (WoW implies it).
  const rollup = weekReady ? await readRollupFacts(admin, shiftDay(day, -14), shiftDay(day, -1)) : [];

  const weekFacts = [...rollup.filter((fact) => fact.day >= shiftDay(day, -6)), ...todayFacts];
  const todayTop = topUserTotals(todayFacts);
  const weekTop = topUserTotals(weekFacts);
  const labels = await readUserLabels(admin, [...new Set([...todayTop, ...weekTop].map((row) => row.userId))]);

  const currentUsd = totalsOf(rollup.filter((fact) => fact.day >= shiftDay(day, -7))).costUsd;
  const previousUsd = totalsOf(rollup.filter((fact) => fact.day < shiftDay(day, -7))).costUsd;

  return {
    day,
    today: breakdownOf(todayFacts, labelled(todayTop, labels)),
    week: weekReady ? { ready: true, value: breakdownOf(weekFacts, labelled(weekTop, labels)) } : { ready: false },
    weekOverWeek: weekOverWeekReady
      ? {
        ready: true,
        value: {
          currentUsd,
          previousUsd,
          absoluteUsd: currentUsd - previousUsd,
          percent: previousUsd === 0 ? null : ((currentUsd - previousUsd) / previousUsd) * 100,
        },
      }
      : { ready: false },
  };
}
