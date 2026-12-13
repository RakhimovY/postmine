


import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';

import { rpc, XAnalyticsStorageError } from './db';
import { CSV_FIELDS, type CsvField, type LoadedOwnMetric, type LoadedOwnSelection, type OwnPost, type OwnPostCounters, type OwnPostKind, type OwnPostsCoverage, type XAnalyticsScope } from './types';
import { METRIC_MAP, type GainMetric } from '@/components/dash/x-analytics/metric-map';
import { mergeDailyHistory } from './daily-history';
import { seriesBasisOf, type SeriesBasis } from './series-basis';

/** rolling = the instant window [asOf - 7x24h, asOf), asOf resolved once (DB clock) unless given; range = metric days. */
export type Period = { kind: 'rolling'; days: 7; asOf?: string } | { kind: 'range'; from: string; to: string };

export type UnknownReason = 'unknown' | 'no_base' | 'incomplete_base' | 'no_coverage' | 'empty_sample';
export type Known<T> = { value: T; complete: boolean } | { value: null; reason: UnknownReason };

/** Previous period of equal length; absoluteChange is known whenever both periods are, even when pct is null. */
export interface Comparison {
  previous: Known<number>;
  absoluteChange: Known<number>;
  pct: Known<number>;
}

export interface Coverage {
  from: string;
  to: string;
  /** Resolved instant of a rolling period; null for a range. */
  asOf: string | null;
  status: 'complete' | 'partial' | 'none';
  refreshedAt: string | null;
  sources: ('api' | 'csv')[];
  partialToday: boolean;
  timezone: string;
  timezoneSource: 'workspace' | 'default' | 'request';
  corpusVersion: number;
}

export interface AccountSummary {
  followers: { current: Known<number>; netChange: Known<number>; vsPrevious: Comparison };
  counts: { total: number; postsAndQuotes: number; replies: number };
  views: { sum: Known<number>; vsPrevious: Comparison };
  publicInteractions: { sum: Known<number>; unknownPosts: number; vsPrevious: Comparison };
  engagementRate: { rate: Known<number>; samplePosts: number; excludedPosts: number; vsPrevious: Comparison };
  bestPost: { post: OwnPost | null; label: 'best' | 'best_among_loaded'; basis: 'cumulative' };
  coverage: Coverage;
}

/** A daily point. `from` (tracked metrics only) is the previous snapshot instant of the deltas that day: the tooltip's "since". */
export interface SeriesPoint { day: string; from?: string; value: number | null; source?: 'csv' | 'tracked' | null }

export const TRACKED_METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes', 'bookmarks', 'publicInteractions'] as const;
export type TrackedMetric = (typeof TRACKED_METRICS)[number];

export class InvalidAggregateQuery extends Error {}

type Scope = XAnalyticsScope;
type Counters = OwnPostCounters;
type StoredPost = Omit<OwnPost, 'hasMedia'>;
type Part = 'posts' | 'profiles' | 'tracked' | 'csv' | 'streak';

export type PostSort = 'recent' | 'views' | 'likes' | 'reposts' | 'replies' | 'bookmarks' | 'interactions';
export interface Streak { days: number; endsOn: string | null; atLeast: boolean }
export type PeriodPostsResult = { posts: OwnPost[]; nextCursor: string | null; coverage: Coverage } | { error: 'stale_cursor' };

interface ProfilePoint { observedAt: string; followers: number | null }
 
export interface TrackedDay { day: string; since: string; values: Record<TrackedMetric, number | null> }
export interface TrackedRead { pairs: number; days: TrackedDay[] }
interface CsvCell { date: string; field: CsvField; value: number; partial: boolean }

export interface PeriodRead {
  timezone: string;
  timezoneSource: Coverage['timezoneSource'];
  now: string;
  today: string;
  from: string;
  to: string;
  prevFrom: string;
  /** Raw DB instant of a rolling period (exact, for cursors); null for a range. */
  asOf: string | null;
  /** Resolved instants (ms): the period [start, end) and the previous one [prevStart, start). */
  start: number;
  end: number;
  prevStart: number;
  days: { day: string; start: string }[];
  corpusVersion: number;
  refreshedAt: string | null;
  covered: { from: string | null; to: string; all: boolean }[];
  posts: StoredPost[] | null;
  latestFollowers: ProfilePoint | null;
  profiles: ProfilePoint[] | null;
  tracked: TrackedRead | null;
  csv: CsvCell[] | null;
  streak: Streak | null;
}

const INTERACTION_FIELDS = ['likes', 'replies', 'reposts', 'quotes', 'bookmarks'] as const;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDay(value: string): boolean {
  if (!DAY_RE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function periodArgs(period: Period): { p_days: number | null; p_from: string | null; p_to: string | null; p_as_of: string | null } {
  if (period.kind === 'rolling') {
    if (period.days !== 7) throw new InvalidAggregateQuery('invalid period');
    if (period.asOf !== undefined && Number.isNaN(Date.parse(period.asOf))) throw new InvalidAggregateQuery('invalid asOf');
    return { p_days: period.days, p_from: null, p_to: null, p_as_of: period.asOf ?? null };
  }
  if (period.kind !== 'range' || !validDay(period.from) || !validDay(period.to) || period.from > period.to) {
    throw new InvalidAggregateQuery('invalid period');
  }
  return { p_days: null, p_from: period.from, p_to: period.to, p_as_of: null };
}

function num(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function counters(raw: Record<string, unknown>): Counters {
  return {
    views: num(raw.views), likes: num(raw.likes), replies: num(raw.replies),
    reposts: num(raw.reposts), quotes: num(raw.quotes), bookmarks: num(raw.bookmarks),
  };
}

function iso(value: unknown): string {
  return new Date(value as string).toISOString();
}

function storedPost(p: Record<string, unknown>): StoredPost {
  const latest = p.latest as Record<string, unknown> | null;
  return {
    ...(p as unknown as StoredPost),
    createdAt: iso(p.createdAt),
    firstSeenAt: iso(p.firstSeenAt),
    fetchedAt: iso(p.fetchedAt),
    latest: latest === null ? null : { ...counters(latest), observedAt: iso(latest.observedAt) },
  };
}

async function readPeriod(scope: Scope, period: Period, parts: Part[], timeZone?: string): Promise<PeriodRead> {
  const raw = await rpc<Record<string, unknown>>(createAdminSupabase(), 'x_analytics_period_read', {
    p_workspace: scope.workspaceId,
    p_x: scope.xUserId,
    ...periodArgs(period),
    p_parts: parts,
    ...(timeZone === undefined ? {} : { p_time_zone: timeZone }),
  });
  return parseRead(raw);
}

function parseRead(raw: Record<string, unknown>): PeriodRead {
  const profile = (row: Record<string, unknown>): ProfilePoint => ({ observedAt: iso(row.observedAt), followers: num(row.followers) });
  const streak = raw.streak as Record<string, unknown> | null | undefined;
  return {
    timezone: raw.timezone as string,
    timezoneSource: raw.timezoneSource as PeriodRead['timezoneSource'],
    now: iso(raw.now),
    today: raw.today as string,
    from: raw.from as string,
    to: raw.to as string,
    prevFrom: raw.prevFrom as string,
    asOf: (raw.asOf as string | null) ?? null,
    start: Date.parse(raw.start as string),
    end: Date.parse(raw.end as string),
    prevStart: Date.parse(raw.prevStart as string),
    days: (raw.days as { day: string; start: string }[]).map((d) => ({ day: d.day, start: iso(d.start) })),
    corpusVersion: Number(raw.corpusVersion),
    refreshedAt: raw.refreshedAt ? iso(raw.refreshedAt) : null,
    covered: (raw.covered as { from: string | null; to: string; all: boolean }[]).map((c) => ({
      from: c.from ? iso(c.from) : null, to: iso(c.to), all: c.all,
    })),
    posts: raw.posts === null ? null : (raw.posts as Record<string, unknown>[]).map(storedPost),
    latestFollowers: raw.latestFollowers ? profile(raw.latestFollowers as Record<string, unknown>) : null,
    profiles: raw.profiles === null ? null : (raw.profiles as Record<string, unknown>[]).map(profile),
    tracked: raw.tracked === null ? null : {
      pairs: Number((raw.tracked as { pairs: unknown }).pairs),
      days: (raw.tracked as { days: Record<string, unknown>[] }).days.map((d) => ({
        day: d.day as string, since: iso(d.since), values: d.values as TrackedDay['values'],
      })),
    },
    csv: raw.csv === null ? null : (raw.csv as Record<string, unknown>[]).map((c) => ({
      date: c.date as string, field: c.field as CsvField, value: Number(c.value), partial: c.partial as boolean,
    })),
    streak: streak ? { days: Number(streak.days), endsOn: (streak.endsOn as string | null) ?? null, atLeast: streak.atLeast as boolean } : null,
  };
}

// ─── metric days ─────────────────────────────────────────────────────────────────────────

/** Local-midnight instants (ms) of every metric day from prevFrom through to + 1. */
function dayStarts(read: PeriodRead): Map<string, number> {
  return new Map(read.days.map((d) => [d.day, Date.parse(d.start)]));
}

function daysBetween(read: PeriodRead, from: string, to: string): string[] {
  return read.days.map((d) => d.day).filter((day) => day >= from && day <= to);
}

function previousDay(read: PeriodRead, day: string): string {
  const index = read.days.findIndex((d) => d.day === day);
  return read.days[index - 1]!.day;
}

function nextStart(read: PeriodRead, starts: Map<string, number>, day: string): number {
  const index = read.days.findIndex((d) => d.day === day);
  return starts.get(read.days[index + 1]!.day)!;
}

/**
 * True when the union of successful scans (overlapping or adjacent, covered_all from the start of
 * history) covers [start, end) without a gap. A span reaching into today needs a scan that ran
 * during today (the same rule as a covered today).
 */
function covers(read: PeriodRead, starts: Map<string, number>, start: number, end: number): boolean {
  const spans = read.covered
    .filter((c) => c.all || c.from !== null)
    .map((c) => ({ from: c.all ? -Infinity : Date.parse(c.from!), to: Date.parse(c.to) }))
    .sort((a, b) => a.from - b.from);
  let reach = start;
  for (const span of spans) {
    if (span.from > reach) break;
    reach = Math.max(reach, span.to);
  }
  const todayStart = starts.get(read.today);
  if (todayStart !== undefined && end > todayStart) return reach > Math.max(start, todayStart);
  return reach >= end;
}

/** A metric day (clipped to the instant window of a rolling period) is covered when the scans cover it whole. */
function dayCovered(read: PeriodRead, starts: Map<string, number>, day: string): boolean {
  if (day > read.today) return false;
  const start = starts.get(day)!;
  const end = nextStart(read, starts, day);
  return read.asOf !== null
    ? covers(read, starts, Math.max(start, read.start), Math.min(end, read.end))
    : covers(read, starts, start, end);
}

function coverageOf(
  read: PeriodRead,
  from: string,
  to: string,
  status: Coverage['status'],
  sources: Coverage['sources'],
  refreshedAt: string | null = read.refreshedAt,
): Coverage {
  return {
    from, to, asOf: read.asOf, status, refreshedAt, sources,
    partialToday: from <= read.today && read.today <= to,
    timezone: read.timezone,
    timezoneSource: read.timezoneSource,
    corpusVersion: read.corpusVersion,
  };
}

/** API coverage of [from, to]: complete when every elapsed metric day is covered. */
function apiCoverage(read: PeriodRead, starts: Map<string, number>, from: string, to: string, hasRows: boolean): Coverage {
  const elapsed = daysBetween(read, from, to).filter((day) => day <= read.today);
  const covered = elapsed.filter((day) => dayCovered(read, starts, day)).length;
  const status: Coverage['status'] = elapsed.length > 0 && covered === elapsed.length
    ? 'complete'
    : covered > 0 || hasRows ? 'partial' : 'none';
  return coverageOf(read, from, to, status, status === 'none' ? [] : ['api']);
}

/** API coverage of an instant window [start, end) of a rolling period: complete when the scans cover it. */
function windowCoverage(read: PeriodRead, starts: Map<string, number>, start: number, end: number, hasRows: boolean): Coverage {
  const complete = covers(read, starts, start, end);
  const touched = read.covered.some((c) => (c.from === null || Date.parse(c.from) < end) && Date.parse(c.to) > start);
  const status: Coverage['status'] = complete ? 'complete' : touched || hasRows ? 'partial' : 'none';
  return coverageOf(read, read.from, read.to, status, status === 'none' ? [] : ['api']);
}

 

function interactionsOf(c: Counters | null): { known: number; complete: boolean; any: boolean } {
  if (!c) return { known: 0, complete: false, any: false };
  let known = 0;
  let complete = true;
  let any = false;
  for (const field of INTERACTION_FIELDS) {
    const value = c[field];
    if (value === null) complete = false;
    else {
      known += value;
      any = true;
    }
  }
  return { known, complete, any };
}

interface PeriodFigures {
  views: Known<number>;
  interactions: Known<number>;
  unknownPosts: number;
  rate: Known<number>;
  samplePosts: number;
  excludedPosts: number;
}

function figures(posts: StoredPost[], coverage: Coverage): PeriodFigures {
  if (coverage.status === 'none') {
    const none: Known<number> = { value: null, reason: 'no_coverage' };
    return { views: none, interactions: none, unknownPosts: 0, rate: none, samplePosts: 0, excludedPosts: 0 };
  }
  const covered = coverage.status === 'complete';
  let views = 0;
  let viewsComplete = true;
  let viewsAny = false;
  let interactions = 0;
  let interactionsAny = false;
  let unknownPosts = 0;
  let sampleViews = 0;
  let sampleInteractions = 0;
  let samplePosts = 0;
  for (const post of posts) {
    const v = post.latest?.views ?? null;
    if (v === null) viewsComplete = false;
    else {
      views += v;
      viewsAny = true;
    }
    const i = interactionsOf(post.latest);
    interactions += i.known;
    interactionsAny ||= i.any;
    if (!i.complete) unknownPosts += 1;
    if (v !== null && i.complete) {
      samplePosts += 1;
      sampleViews += v;
      sampleInteractions += i.known;
    }
  }
  const excludedPosts = posts.length - samplePosts;
  let rate: Known<number>;
  if (posts.length === 0) rate = { value: null, reason: 'empty_sample' };
  else if (samplePosts === 0) rate = { value: null, reason: 'unknown' };
  else if (sampleViews === 0) rate = { value: null, reason: 'no_base' };
  else rate = { value: (100 * sampleInteractions) / sampleViews, complete: covered && excludedPosts === 0 };
  // A nonempty sample with no known value is unknown, never a measured 0; an empty covered period is 0.
  return {
    views: posts.length > 0 && !viewsAny ? { value: null, reason: 'unknown' } : { value: views, complete: covered && viewsComplete },
    interactions: posts.length > 0 && !interactionsAny
      ? { value: null, reason: 'unknown' }
      : { value: interactions, complete: covered && unknownPosts === 0 },
    unknownPosts,
    rate,
    samplePosts,
    excludedPosts,
  };
}



function compare(current: Known<number>, previous: Known<number>, currentPartialToday: boolean): Comparison {
  if (current.value === null || previous.value === null) {
    return { previous, absoluteChange: { value: null, reason: 'unknown' }, pct: { value: null, reason: 'unknown' } };
  }
  const bothComplete = current.complete && previous.complete && !currentPartialToday;
  const absoluteChange: Known<number> = { value: current.value - previous.value, complete: bothComplete };
  let pct: Known<number>;
  if (previous.value <= 0) pct = { value: null, reason: 'no_base' };
  else if (!bothComplete) pct = { value: null, reason: 'incomplete_base' };
  else pct = { value: (100 * (current.value - previous.value)) / previous.value, complete: true };
  return { previous, absoluteChange, pct };
}

function compareId(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x === y ? 0 : x > y ? 1 : -1;
}

/** Negative means ahead: known views, complete interactions, newer instant, numeric id desc. */
export function comparePopularOwnPosts(
  a: Pick<OwnPost, 'postId' | 'createdAt' | 'latest'>,
  b: Pick<OwnPost, 'postId' | 'createdAt' | 'latest'>,
): number {
  const av = a.latest?.views ?? null;
  const bv = b.latest?.views ?? null;
  if (av === null && bv !== null) return 1;
  if (av !== null && bv === null) return -1;
  if (av !== null && bv !== null && av !== bv) return bv - av;
  const ai = interactionsOf(a.latest);
  const bi = interactionsOf(b.latest);
  if (ai.complete !== bi.complete) return ai.complete ? -1 : 1;
  if (ai.complete && ai.known !== bi.known) return bi.known - ai.known;
  const byCreated = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  return byCreated !== 0 ? byCreated : compareId(b.postId, a.postId);
}

/** Exact median and known-view ranking of the full loaded baseline, before kernel exclusions. */
export function deriveLoadedOwnSelection(rows: readonly LoadedOwnMetric[]): LoadedOwnSelection {
  const ranked: LoadedOwnMetric[] = [];
  const views: number[] = [];
  let eligibleLoadedCount = 0;
  for (const row of rows) {
    if (row.kind !== 'original' && row.kind !== 'quote') continue;
    eligibleLoadedCount += 1;
    if (row.latest?.views == null) continue;
    ranked.push(row);
    views.push(row.latest.views);
  }
  ranked.sort(comparePopularOwnPosts);
  views.sort((a, b) => a - b);
  const middle = Math.floor(views.length / 2);
  const medianViews = views.length < 2 ? null : views.length % 2 === 1
    ? views[middle]!
    : views[middle - 1]! / 2 + views[middle]! / 2;
  return {
    rankedPostIds: ranked.map((row) => row.postId),
    medianViews,
    eligibleLoadedCount,
    knownViewsCount: views.length,
    unknownViewsCount: eligibleLoadedCount - views.length,
  };
}

 
function bestPostOf(posts: StoredPost[]): StoredPost | null {
  let best: StoredPost | null = null;
  for (const post of posts) {
    if (post.kind === 'reply' || post.latest?.views == null) continue;
    if (best === null || comparePopularOwnPosts(post, best) < 0) best = post;
  }
  return best;
}

 

/** Latest profile snapshot at or before the instant, by observation time (NULL followers kept). */
function followersAt(profiles: ProfilePoint[], at: number): ProfilePoint | null {
  let found: ProfilePoint | null = null;
  for (const p of profiles) {
    if (Date.parse(p.observedAt) <= at) found = p;
    else break;
  }
  return found;
}



function netChange(profiles: ProfilePoint[], start: number, end: number, complete: boolean): Known<number> {
  const a = followersAt(profiles, start);
  const b = followersAt(profiles, end);
  if (!a || !b || Date.parse(b.observedAt) <= start || a.followers === null || b.followers === null) {
    return { value: null, reason: 'unknown' };
  }
  return { value: b.followers - a.followers, complete };
}

// ─── public API ──────────────────────────────────────────────────────────────────────────

export async function getAccountSummary(input: Scope & { period: Period }): Promise<AccountSummary> {
  return accountSummaryOf(await readPeriod(input, input.period, ['posts', 'profiles']));
}

function accountSummaryOf(read: PeriodRead): AccountSummary {
  const starts = dayStarts(read);
  const rolling = read.asOf !== null;
  const start = read.start;
  const end = rolling ? read.end : Math.min(read.end, Date.parse(read.now));
  const posts = read.posts!.map((p) => ({ post: p, at: Date.parse(p.createdAt) }));
  const current = posts.filter((p) => p.at >= start && p.at < read.end).map((p) => p.post);
  const previous = posts.filter((p) => p.at >= read.prevStart && p.at < start).map((p) => p.post);
  const coverage = rolling
    ? windowCoverage(read, starts, start, read.end, current.length > 0)
    : apiCoverage(read, starts, read.from, read.to, current.length > 0);
  const prevCoverage = rolling
    ? windowCoverage(read, starts, read.prevStart, start, previous.length > 0)
    : apiCoverage(read, starts, read.prevFrom, previousDay(read, read.from), previous.length > 0);
  // Range periods containing today are partial; rolling windows never are.
  const partial = !rolling && coverage.partialToday;
  const cur = figures(current, coverage);
  const prev = figures(previous, prevCoverage);
  const profiles = read.profiles!;
  const followerChange = netChange(profiles, start, end, !partial);
  const prevFollowerChange = netChange(profiles, read.prevStart, start, true);
  const best = bestPostOf(current);
  const unknownBestViews = current.some((p) => p.kind !== 'reply' && (p.latest?.views ?? null) === null);
  return {
    followers: {
      // The latest snapshot by observation time; its NULL followers is unknown, never an older value.
      current: read.latestFollowers?.followers != null
        ? { value: read.latestFollowers.followers, complete: true }
        : { value: null, reason: 'unknown' },
      netChange: followerChange,
      vsPrevious: compare(followerChange, prevFollowerChange, partial),
    },
    counts: {
      total: current.length,
      postsAndQuotes: current.filter((p) => p.kind !== 'reply').length,
      replies: current.filter((p) => p.kind === 'reply').length,
    },
    views: { sum: cur.views, vsPrevious: compare(cur.views, prev.views, partial) },
    publicInteractions: {
      sum: cur.interactions,
      unknownPosts: cur.unknownPosts,
      vsPrevious: compare(cur.interactions, prev.interactions, partial),
    },
    engagementRate: {
      rate: cur.rate,
      samplePosts: cur.samplePosts,
      excludedPosts: cur.excludedPosts,
      vsPrevious: compare(cur.rate, prev.rate, partial),
    },
    bestPost: {
      post: best ? { ...best, hasMedia: best.mediaCount > 0 } : null,
      label: coverage.status === 'complete' && !unknownBestViews ? 'best' : 'best_among_loaded',
      basis: 'cumulative',
    },
    coverage,
  };
}



export async function getDailySeries(input: Scope & { period: Period; metric: string; source: 'csv' | 'tracked' }): Promise<{
  points: SeriesPoint[];
  coverage: Coverage;
}> {
  if (input.source === 'csv') {
    if (!(CSV_FIELDS as readonly string[]).includes(input.metric)) throw new InvalidAggregateQuery('invalid metric');
    const read = await readPeriod(input, input.period, ['csv']);
    return dailySeriesOf(read, input.metric, 'csv');
  }
  if (input.source !== 'tracked' || !(TRACKED_METRICS as readonly string[]).includes(input.metric)) {
    throw new InvalidAggregateQuery('invalid metric');
  }
  return dailySeriesOf(await readPeriod(input, input.period, ['tracked']), input.metric, 'tracked');
}

 
export interface BasedSeries { points: SeriesPoint[]; coverage: Coverage; basis: SeriesBasis }

function basedSeries(read: PeriodRead, observed: SeriesPoint[], observedCoverage: Coverage, metric: PublishedMetric): BasedSeries {
  if (seriesBasisOf(observed, read.today) === 'observed') return { points: observed, coverage: observedCoverage, basis: 'observed' };
  return { points: publishedPoints(read, metric), coverage: publishedCoverage(read), basis: 'publish_date' };
}



export async function getDailyHistory(input: Scope & { period: Period; metric: GainMetric }): Promise<BasedSeries> {
  const mapping = METRIC_MAP.find((entry) => entry.metric === input.metric)!;
  const read = await readPeriod(input, input.period, ['csv', 'tracked', 'posts']);
  const exported = dailySeriesOf(read, mapping.csv[0], 'csv');
  const tracked = dailySeriesOf(read, mapping.tracked, 'tracked');
  return basedSeries(read, mergeDailyHistory(exported.points, tracked.points), tracked.coverage, input.metric);
}

 
export async function getChartSeries(input: Scope & { period: Period; metric: 'views' | 'publicInteractions' }): Promise<BasedSeries> {
  return chartSeriesOf(await readPeriod(input, input.period, ['tracked', 'posts']), input.metric);
}

function chartSeriesOf(read: PeriodRead, metric: 'views' | 'publicInteractions'): BasedSeries {
  const tracked = dailySeriesOf(read, metric, 'tracked');
  return basedSeries(read, tracked.points, tracked.coverage, metric);
}

 
export const PUBLISHED_FIELDS = ['likes', 'reposts', 'replies', 'bookmarks'] as const;
export type PublishedField = (typeof PUBLISHED_FIELDS)[number];
export type PublishedMetric = 'views' | 'publicInteractions' | PublishedField;

/** The value one post contributes to a tile sum: its latest views, its known public interactions, or one interaction field. */
function publishedValue(latest: Counters | null, metric: PublishedMetric): number | null {
  if (metric === 'views') return latest?.views ?? null;
  if (metric === 'publicInteractions') {
    const counted = interactionsOf(latest);
    return counted.any ? counted.known : null;
  }
  return latest?.[metric] ?? null;
}

function postsInWindow(read: PeriodRead): StoredPost[] {
  return read.posts!.filter((post) => { const at = Date.parse(post.createdAt); return at >= read.start && at < read.end; });
}

/**
 * Own posts and replies per PUBLISH day of the period: the tile sums (latest counters, replies included), split by the day each
 * post was created. A day with a known total keeps it, even under partial collection (a lower bound, never dropped); a day with
 * posts but no known counter is null; a day without posts is a measured 0 when the scans cover its window-clipped span, else null.
 * The first and last day are clipped to the resolved window, so a rolling noon-to-noon period uses its real boundaries.
 * Pure over one period read: no new SQL, no X calls.
 */
export function publishedPoints(read: PeriodRead, metric: PublishedMetric): SeriesPoint[] {
  const starts = dayStarts(read);
  const ordered = read.days.map((d) => ({ day: d.day, start: Date.parse(d.start) }));
  const buckets = new Map<string, { sum: number; any: boolean }>();
  for (const post of postsInWindow(read)) {
    const at = Date.parse(post.createdAt);
    let index = -1;
    for (let i = 0; i < ordered.length; i += 1) if (ordered[i]!.start <= at) index = i;
    const day = ordered[index]?.day;
    if (!day) continue;
    const bucket = buckets.get(day) ?? { sum: 0, any: false };
    const value = publishedValue(post.latest, metric);
    if (value !== null) {
      bucket.sum += value;
      bucket.any = true;
    }
    buckets.set(day, bucket);
  }
  return ordered.flatMap((entry, index) => {
    if (entry.day < read.from || entry.day > read.to) return [];
    const bucket = buckets.get(entry.day);
    if (bucket?.any) return [{ day: entry.day, value: bucket.sum }];
    const start = Math.max(entry.start, read.start);
    const end = Math.min(ordered[index + 1]?.start ?? read.end, read.end);
    if (!covers(read, starts, start, end)) return [{ day: entry.day, value: null }];
    return [{ day: entry.day, value: bucket ? null : 0 }];
  });
}

function publishedCoverage(read: PeriodRead): Coverage {
  return windowCoverage(read, dayStarts(read), read.start, read.end, postsInWindow(read).length > 0);
}

export async function getPublishedDailySeries(input: Scope & { period: Period; metric: PublishedMetric }): Promise<{
  points: SeriesPoint[];
  coverage: Coverage;
}> {
  const read = await readPeriod(input, input.period, ['posts']);
  return { points: publishedPoints(read, input.metric), coverage: publishedCoverage(read) };
}

/** The four per-field published series of one period from ONE read (one request for the four interaction cards). */
export async function getPublishedFieldSeries(input: Scope & { period: Period }): Promise<{
  fields: Record<PublishedField, SeriesPoint[]>;
  coverage: Coverage;
}> {
  const read = await readPeriod(input, input.period, ['posts']);
  const fields = Object.fromEntries(PUBLISHED_FIELDS.map((field) => [field, publishedPoints(read, field)])) as Record<PublishedField, SeriesPoint[]>;
  return { fields, coverage: publishedCoverage(read) };
}



export async function getFollowerSeries(input: Scope & { period: Period }): Promise<{
  points: { day: string; followers: number | null; carried: boolean; netChange: number | null }[];
  source: 'profile';
  coverage: Coverage;
}> {
  return followerSeriesOf(await readPeriod(input, input.period, ['profiles']));
}

export interface CalendarData {
  days: { day: string; posts: number | null; replies: number | null }[];
  streak: Streak;
  coverage: Coverage;
}

/**
 * Own posts (originals + quotes) and replies per metric day; a day without coverage is null.
 * streak = consecutive metric days with >= 1 own post or reply, ending today when today has one,
 * else yesterday (today's partial state never breaks it); it stops at the first covered day
 * without one, or at the first uncovered day as a lower bound (atLeast).
 */
export async function getCalendar(input: Scope & { period: Period }): Promise<CalendarData> {
  return calendarOf(await readPeriod(input, input.period, ['posts', 'streak']));
}

function calendarOf(read: PeriodRead): CalendarData {
  const starts = dayStarts(read);
  // A rolling period counts only posts inside its resolved instant window.
  const from = read.asOf !== null ? read.start : starts.get(read.from)!;
  const until = read.asOf !== null ? read.end : Infinity;
  const current = read.posts!.filter((p) => Date.parse(p.createdAt) >= from && Date.parse(p.createdAt) < until);
  const days = daysBetween(read, read.from, read.to).map((day) => {
    if (!dayCovered(read, starts, day)) return { day, posts: null, replies: null };
    const dayStart = starts.get(day)!;
    const dayEnd = nextStart(read, starts, day);
    const own = current.filter((p) => Date.parse(p.createdAt) >= dayStart && Date.parse(p.createdAt) < dayEnd);
    return { day, posts: own.filter((p) => p.kind !== 'reply').length, replies: own.filter((p) => p.kind === 'reply').length };
  });
  return { days, streak: read.streak!, coverage: apiCoverage(read, starts, read.from, read.to, current.length > 0) };
}

const SORTS: Record<PostSort, true> = { recent: true, views: true, likes: true, reposts: true, replies: true, bookmarks: true, interactions: true };
const KINDS: Record<OwnPostKind, true> = { original: true, reply: true, quote: true };

interface PageCursor {
  /** sort, requested period (without asOf) and kinds the cursor is valid for */
  query: string;
  /** page 1's resolved boundaries, reused by every continuation (never re-resolved) */
  bounds: { asOf: string | null; since: string; until: string };
  /** data stamp of the snapshot it was issued from */
  stamp: string;
  cutoff?: string;
  /** keyset: null group, metric value, raw created_at, post id */
  key: [boolean, string | null, string, string];
}

const instant = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function decodePageCursor(cursor: string): PageCursor {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as PageCursor;
    const [isNull, metric, createdAt, postId] = value.key;
    if (typeof value.query === 'string' && typeof value.stamp === 'string' && typeof isNull === 'boolean'
      && (value.bounds.asOf === null || instant(value.bounds.asOf)) && instant(value.bounds.since) && instant(value.bounds.until)
      && (value.cutoff === undefined || instant(value.cutoff))
      && (metric === null ? isNull : !isNull && /^[0-9]+$/.test(metric))
      && instant(createdAt) && /^[0-9]+$/.test(postId)) {
      return value;
    }
  } catch {
    // fall through to the typed refusal below
  }
  throw new InvalidAggregateQuery('invalid cursor');
}

/** All time can acquire an earlier stored start while a pinned list is being scrolled. */
export function pinnedRangePeriod(cursor: string): Extract<Period, { kind: 'range' }> {
  try {
    const page = decodePageCursor(cursor);
    const args = JSON.parse(page.query)[1] as { p_days: unknown; p_from: unknown; p_to: unknown };
    if (page.cutoff && page.bounds.asOf === null && args.p_days === null
      && typeof args.p_from === 'string' && typeof args.p_to === 'string'
      && validDay(args.p_from) && validDay(args.p_to)) {
      return { kind: 'range', from: args.p_from, to: args.p_to };
    }
  } catch {
    // The public list reader still validates the complete query and candidate stamp.
  }
  throw new InvalidAggregateQuery('invalid pinned range cursor');
}

/**
 * DB-only page of the period's own content with each post's latest metrics. sort 'recent' =
 * created_at desc, post_id desc; 'views'/'likes' = that latest counter desc with unknown values
 * after all known ones (never ranked as 0), then created_at desc, post_id desc. The opaque cursor
 * is valid only for the same sort, period and kinds (else InvalidAggregateQuery); it carries page
 * 1's resolved boundaries (rolling: asOf and its instant window; range: the metric-day instants),
 * which continuations reuse, and is bound to the read-only data stamp (corpus_version, snapshot
 * count, newest snapshot time): a changed stamp -> { error: 'stale_cursor' }, no partial page;
 * the caller restarts from page 1. Never calls the provider, never triggers freshness work.
 */
export async function listPeriodPosts(input: Scope & {
  period: Period;
  kinds?: OwnPostKind[];
  sort?: PostSort;
  cursor?: string;
  limit?: number;
  q?: string;
  pin?: true;
   
  onRead?: (metadata: { dataStamp: string; cutoff: string | null }) => void;
}): Promise<PeriodPostsResult> {
  const sort = input.sort ?? 'recent';
  const limit = input.limit ?? 100;
  if (!SORTS[sort]) throw new InvalidAggregateQuery('invalid sort');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new InvalidAggregateQuery('invalid limit');
  if (input.kinds && (input.kinds.length === 0 || input.kinds.some((kind) => !KINDS[kind]))) throw new InvalidAggregateQuery('invalid kinds');
  const args = periodArgs(input.period);
  const q = input.q?.trim();
  if (q !== undefined && (q.length < 1 || q.length > 100)) throw new InvalidAggregateQuery('invalid search');
  const query = JSON.stringify([sort, { ...args, p_as_of: null }, input.kinds ? [...new Set(input.kinds)].sort() : null,
    ...(q !== undefined || input.pin ? [q ?? null, input.pin ?? false] : [])]);
  const after = input.cursor ? decodePageCursor(input.cursor) : null;
  if (after && after.query !== query) throw new InvalidAggregateQuery('cursor of another query');
  if (after && Boolean(after.cutoff) !== Boolean(input.pin)) throw new InvalidAggregateQuery('cursor pin mismatch');
  const raw = await rpc<{ read: Record<string, unknown>; stamp: string; dataStamp: string; since: string; until: string; cutoff: string | null; posts: Record<string, unknown>[] }>(
    createAdminSupabase(), 'x_analytics_period_posts', {
      p_workspace: input.workspaceId,
      p_x: input.xUserId,
      ...args,
      p_as_of: after ? after.bounds.asOf : args.p_as_of,
      p_since: after ? after.bounds.since : null,
      p_until: after ? after.bounds.until : null,
      p_kinds: input.kinds ?? null,
      p_sort: sort,
      p_limit: limit + 1,
      p_after_null: after ? after.key[0] : null,
      p_after_value: after ? after.key[1] : null,
      p_after_created: after ? after.key[2] : null,
      p_after_post: after ? after.key[3] : null,
      p_q: q ?? null,
      p_pin: input.pin ?? false,
      p_cutoff: after?.cutoff ?? null,
    },
  );
  const read = parseRead(raw.read);
  const stamp = raw.stamp;
  if (after && after.stamp !== stamp) return { error: 'stale_cursor' };
  input.onRead?.({ dataStamp: raw.dataStamp, cutoff: raw.cutoff });
  const page = raw.posts.slice(0, limit);
  const last = page[page.length - 1];
  let nextCursor: string | null = null;
  if (raw.posts.length > limit && last) {
    const latest = last.latest as Record<string, unknown> | null;
    const interactionValues = INTERACTION_FIELDS.map((field) => latest?.[field] ?? null);
    const sortValue = sort === 'interactions'
      ? interactionValues.every((v) => v !== null) ? interactionValues.reduce<number>((sum, v) => sum + Number(v), 0) : null
      : latest?.[sort] ?? null;
    const metric = sort === 'recent' || sortValue === null ? null : String(sortValue);
    const cursor: PageCursor = {
      query,
      bounds: { asOf: read.asOf, since: raw.since, until: raw.until },
      stamp,
      ...(raw.cutoff ? { cutoff: raw.cutoff } : {}),
      key: [metric === null, metric, last.createdAt as string, last.postId as string],
    };
    nextCursor = Buffer.from(JSON.stringify(cursor)).toString('base64url');
  }
  const starts = dayStarts(read);
  return {
    posts: page.map((p) => {
      const post = storedPost(p);
      return { ...post, hasMedia: post.mediaCount > 0 };
    }),
    nextCursor,
    coverage: read.asOf !== null
      ? windowCoverage(read, starts, Date.parse(raw.since), Date.parse(raw.until), page.length > 0)
      : apiCoverage(read, starts, read.from, read.to, page.length > 0),
  };
}

export interface EngagementBreakdown {
  likes: Known<number>; reposts: Known<number>; replies: Known<number>; bookmarks: Known<number>;
  shares: Record<PublishedField, number | null>;
  /** Per field: the period against the previous window of the same length (the Home Impressions comparison, for the Analytics cards). */
  vsPrevious: Record<PublishedField, Comparison>;
  coverage: Coverage;
}

/** One field's total over a window: the sum of its known values; unknown when no post has one; complete when every post has one. */
function fieldTotal(posts: StoredPost[], field: PublishedField, coverage: Coverage): Known<number> {
  const values = posts.map((p) => p.latest?.[field] ?? null).filter((v): v is number => v !== null);
  if (posts.length > 0 && values.length === 0) return { value: null, reason: 'unknown' };
  if (posts.length === 0 && coverage.status === 'none') return { value: null, reason: 'no_coverage' };
  return { value: values.reduce((sum, v) => sum + v, 0), complete: values.length === posts.length && coverage.status === 'complete' };
}

/** Latest counters of own originals, quotes and replies, with unknown distinct from covered zero. */
export async function getEngagementBreakdown(input: Scope & { period: Period }): Promise<EngagementBreakdown> {
  return engagementBreakdownOf(await readPeriod(input, input.period, ['posts']));
}

function engagementBreakdownOf(read: PeriodRead): EngagementBreakdown {
  const posts = postsInWindow(read);
  const previous = read.posts!.filter((p) => { const at = Date.parse(p.createdAt); return at >= read.prevStart && at < read.start; });
  const coverage = read.asOf !== null
    ? windowCoverage(read, dayStarts(read), read.start, read.end, posts.length > 0)
    : apiCoverage(read, dayStarts(read), read.from, read.to, posts.length > 0);
  const prevCoverage = read.asOf !== null
    ? windowCoverage(read, dayStarts(read), read.prevStart, read.start, previous.length > 0)
    : apiCoverage(read, dayStarts(read), read.prevFrom, previousDay(read, read.from), previous.length > 0);
  const totals = Object.fromEntries(PUBLISHED_FIELDS.map((field) => [field, fieldTotal(posts, field, coverage)])) as Record<PublishedField, Known<number>>;
  const previousTotals = Object.fromEntries(PUBLISHED_FIELDS.map((field) => [field, fieldTotal(previous, field, prevCoverage)])) as Record<PublishedField, Known<number>>;
  const denominator = PUBLISHED_FIELDS.every((field) => totals[field].value !== null)
    ? PUBLISHED_FIELDS.reduce((sum, field) => sum + totals[field].value!, 0) : null;
  return {
    likes: totals.likes, reposts: totals.reposts, replies: totals.replies, bookmarks: totals.bookmarks,
    shares: Object.fromEntries(PUBLISHED_FIELDS.map((field) => [field, denominator !== null && denominator > 0
      ? totals[field].value! / denominator : null])) as EngagementBreakdown['shares'],
    vsPrevious: Object.fromEntries(PUBLISHED_FIELDS.map((field) => [field, compare(totals[field], previousTotals[field], coverage.partialToday)])) as EngagementBreakdown['vsPrevious'],
    coverage,
  };
}

export type HomeChartPart = { status: 'ok'; data: BasedSeries } | { status: 'error' };

/** Same scope/rolling asOf/timezone arguments as the six standalone reads; only their parts are unioned. */
export async function getHomeAggregates(input: Scope & { period: Period }) {
  const read = await readPeriod(input, input.period, ['posts', 'profiles', 'tracked', 'streak']);
  // Optional charts fail independently and silently, just as their standalone browser reads do.
  const chart = (metric: 'views' | 'publicInteractions'): HomeChartPart => {
    try { return { status: 'ok', data: chartSeriesOf(read, metric) }; }
    catch { return { status: 'error' }; }
  };
  return {
    summary: accountSummaryOf(read), followers: followerSeriesOf(read), calendar: calendarOf(read),
    engagement: engagementBreakdownOf(read), views: chart('views'), publicInteractions: chart('publicInteractions'),
  };
}

export interface ActivityHeatmap {
  cells: { weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6; hour: number; posts: number; views: number | null; complete: boolean }[];
  basis: 'publish_time';
  coverage: Coverage;
}

/** Current cumulative counters grouped by publication time, never by the time views happened. */
export async function getActivityHeatmap(input: Scope & { period: Period; timeZone?: string }): Promise<ActivityHeatmap> {
  let read: PeriodRead;
  try {
    read = await readPeriod(input, input.period, ['posts'], input.timeZone);
  } catch (error) {
    // This exact RPC refusal denotes its supplied time-zone check (private.is_time_zone), not other queries.
    if (typeof input.timeZone === 'string' && error instanceof XAnalyticsStorageError
      && error.fn === 'x_analytics_period_read' && error.dbMessage === 'x_analytics_invalid_query') {
      throw new InvalidAggregateQuery('invalid timezone');
    }
    throw error;
  }
  const posts = read.posts!.filter((p) => Date.parse(p.createdAt) >= read.start && Date.parse(p.createdAt) < read.end);
  const coverage = read.asOf !== null
    ? windowCoverage(read, dayStarts(read), read.start, read.end, posts.length > 0)
    : apiCoverage(read, dayStarts(read), read.from, read.to, posts.length > 0);
  const cells: ActivityHeatmap['cells'] = Array.from({ length: 168 }, (_, index) => ({
    weekday: Math.floor(index / 24) as ActivityHeatmap['cells'][number]['weekday'],
    hour: index % 24, posts: 0, views: coverage.status === 'complete' ? 0 : null, complete: coverage.status === 'complete',
  }));
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: read.timezone, weekday: 'short', hour: '2-digit', hourCycle: 'h23' });
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const knownCounts = new Uint32Array(168);
  for (const post of posts) {
    const parts = formatter.formatToParts(new Date(post.createdAt));
    const weekday = weekdays[parts.find((p) => p.type === 'weekday')!.value]!;
    const hour = Number(parts.find((p) => p.type === 'hour')!.value);
    const index = weekday * 24 + hour;
    const cell = cells[index]!;
    cell.posts += 1;
    const views = post.latest?.views ?? null;
    if (views !== null) {
      cell.views = (knownCounts[index] === 0 ? 0 : cell.views!) + views;
      knownCounts[index] += 1;
    }
  }
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i]!;
    if (cell.posts > 0) {
      if (knownCounts[i] === 0) cell.views = null;
      cell.complete = knownCounts[i] === cell.posts;
    }
  }
  return { cells, basis: 'publish_time', coverage };
}

export interface AnalyticsContext {
  asOf: string; today: string; timezone: string; historyStart: string | null; csvDates: string[];
  coverage: OwnPostsCoverage; dataStamp: string;
}

/** One DB snapshot of the view clock, stored coverage and current data stamp. */
export async function getAnalyticsContext(scope: Scope, asOf?: string): Promise<AnalyticsContext> {
  if (asOf !== undefined && !instant(asOf)) throw new InvalidAggregateQuery('invalid asOf');
  return rpc(createAdminSupabase(), 'x_analytics_view_context', {
    p_workspace: scope.workspaceId, p_x: scope.xUserId, p_as_of: asOf ?? null,
  });
}

 
function dailySeriesOf(read: PeriodRead, metricName: string, source: 'tracked' | 'csv'): { points: SeriesPoint[]; coverage: Coverage } {
  const input = { metric: metricName };
  if (source === 'csv') {
    const cells = read.csv!.filter((c) => c.field === input.metric);
    const byDate = new Map(cells.map((c) => [c.date, c]));
    const days = daysBetween(read, read.from, read.to);
    const present = days.filter((day) => byDate.has(day));
    const status: Coverage['status'] = present.length === 0 ? 'none'
      : present.length === days.length && present.every((day) => !byDate.get(day)!.partial) ? 'complete' : 'partial';
    return {
      points: days.map((day) => ({ day, value: byDate.get(day)?.value ?? null })),
      coverage: coverageOf(read, read.from, read.to, status, status === 'none' ? [] : ['csv'], null),
    };
  }
  return trackedDailyOf(read, input.metric as TrackedMetric);
}

 
function trackedDailyOf(read: PeriodRead, metric: TrackedMetric): { points: SeriesPoint[]; coverage: Coverage } {
  const byDay = new Map(read.tracked!.days.map((d) => [d.day, d]));
  const points: SeriesPoint[] = daysBetween(read, read.from, read.to).map((day) => {
    const bucket = byDay.get(day);
    return bucket ? { day, from: bucket.since, value: bucket.values[metric] } : { day, value: null };
  });
  return { points, coverage: apiCoverage(read, dayStarts(read), read.from, read.to, read.tracked!.pairs > 0) };
}

export interface FollowerSeries {
  points: { day: string; followers: number | null; carried: boolean; netChange: number | null }[];
  source: 'profile';
  coverage: Coverage;
}

function followerSeriesOf(read: PeriodRead): FollowerSeries {
  const starts = dayStarts(read);
  const profiles = read.profiles!;
  const rolling = read.asOf !== null;
  const now = Date.parse(read.now);
  let previous = followersAt(profiles, rolling ? read.start : starts.get(read.from)!);
  const points = daysBetween(read, read.from, read.to).map((day) => {
    const start = starts.get(day)!;
    const dayEnd = day === read.today ? now : nextStart(read, starts, day);
    const snapshot = day > read.today ? null : followersAt(profiles, rolling ? Math.min(dayEnd, read.end) : dayEnd);
    const carried = snapshot !== null && Date.parse(snapshot.observedAt) < start;
    const change = snapshot?.followers != null && previous?.followers != null && !carried
      ? snapshot.followers - previous.followers
      : null;
    previous = snapshot;
    return { day, followers: snapshot?.followers ?? null, carried, netChange: change };
  });
  const known = points.filter((p) => p.followers !== null && p.day <= read.today).length;
  const elapsed = points.filter((p) => p.day <= read.today).length;
  const status: Coverage['status'] = known === 0 ? 'none' : known === elapsed ? 'complete' : 'partial';
  return { points, source: 'profile', coverage: coverageOf(read, read.from, read.to, status, status === 'none' ? [] : ['api']) };
}

export interface DailyExportData {
  days: string[];
  tracked: Record<string, { points: SeriesPoint[]; coverage: Coverage }>;
  followers: FollowerSeries;
  csv: { date: string; field: CsvField; value: number; partial: boolean }[];
}

/** All daily export metrics calculated from ONE immutable SQL read, including every interval. */
export async function getDailyExportData(input: Scope & { period: Period }): Promise<DailyExportData> {
  const raw = await rpc<Record<string, unknown>>(createAdminSupabase(), 'x_analytics_export_daily', {
    p_workspace: input.workspaceId, p_x: input.xUserId, ...periodArgs(input.period),
  });
  const read = parseRead(raw);
  return {
    days: daysBetween(read, read.from, read.to),
    tracked: Object.fromEntries(TRACKED_METRICS.map((metric) => [metric, dailySeriesOf(read, metric, 'tracked')])),
    followers: followerSeriesOf(read),
    csv: read.csv!,
  };
}
