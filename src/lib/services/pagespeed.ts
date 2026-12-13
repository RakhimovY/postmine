


import 'server-only';

import { cwvBand } from '@/lib/projects/audit-types';
import { logWarn } from '@/lib/log';
import { routing } from '@/i18n/routing';
import type {
  CategoryScores,
  CoreWebVital,
  AuditIssue,
  AuditIssueLocale,
  AuditStage,
  StrategyError,
} from '@/lib/projects/audit-types';

const PSI_ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';



export const PSI_TIMEOUT_MS: Record<'mobile' | 'desktop', number> = {
  mobile: 90_000,
  desktop: 90_000,
};

/**
 * Wall-clock budget (ms) for ONE PSI strategy unit, including its bounded retry. A second attempt
 * fires only when it still fits inside this budget, so each unit is capped at 2x90s fetches within
 * 190s. Mobile and desktop execute concurrently, including in a fresh poll-scheduled background
 * invocation, so the route wall time remains the maximum unit budget rather than their sum.
 * Raising PSI_TIMEOUT_MS without raising this budget suppresses the retry instead of overrunning.
 */
export const PSI_LEG_BUDGET_MS = 190_000;



export function shouldRetryStrategy(
  fetchResult: StrategyFetch,
  elapsedMs: number,
  timeoutMs: number,
  budgetMs: number,
): boolean {
  if (fetchResult.parse) return false;
  if (fetchResult.error === 'quota') return false;
  return elapsedMs + timeoutMs <= budgetMs;
}
/** Cap on the Problems list returned to the UI. */
const MAX_ISSUES = 8;

/** Lighthouse audit id for each CWV key (the lab metric audits). */
const CWV_AUDIT_ID: Record<CoreWebVital['key'], string> = {
  lcp: 'largest-contentful-paint',
  fcp: 'first-contentful-paint',
  tbt: 'total-blocking-time',
  cls: 'cumulative-layout-shift',
};

const CWV_KEYS = Object.keys(CWV_AUDIT_ID) as CoreWebVital['key'][];
const CWV_AUDIT_IDS = new Set(Object.values(CWV_AUDIT_ID));

/** Audit scoreDisplayModes that carry a meaningful pass/fail score (vs informative/manual). */
const SCORED_MODES = new Set(['binary', 'numeric', 'metricSavings']);

interface LhAudit {
  id?: string;
  title?: string;
  description?: string;
  score?: number | null;
  scoreDisplayMode?: string;
  displayValue?: string | null;
  numericValue?: number | null;
  numericUnit?: string | null;
}

/** The per-strategy parse the assembler consumes. */
export interface StrategyParse {
  scores: CategoryScores;
  coreWebVitals: CoreWebVital[];
  issues: AuditIssue[];
  pageSizeBytes: number | null;
  pageSizeText: string | null;
  domSize: number | null;
  domSizeText: string | null;
}

/** The PSI-derived Technical bits the audit route merges into TechnicalBlock. */
export interface PagespeedTechnical {
  onPageScore: number | null;
  pageSizeBytes: number | null;
  pageSizeText: string | null;
  domSize: number | null;
  domSizeText: string | null;
}

// ─── pure parser (tested against the real fixture) ───────────────────────────────

/** 0..1 -> 0..100 int, or null when absent. */
function pct(score: unknown): number | null {
  return typeof score === 'number' ? Math.round(score * 100) : null;
}

function severityOf(score: number): AuditIssue['severity'] {
  if (score < 0.5) return 'high';
  if (score < 0.9) return 'medium';
  return 'low';
}

/**
 * Parse ONE PSI strategy response. Returns null for an error / non-Lighthouse body
 * (e.g. the 429 quota error has no `lighthouseResult`).
 */
export function parseStrategy(psi: unknown): StrategyParse | null {
  const lhr = (psi as { lighthouseResult?: Record<string, unknown> } | null)?.lighthouseResult;
  if (!lhr || typeof lhr !== 'object') return null;

  const categories = (lhr.categories ?? {}) as Record<string, { score?: number | null }>;
  const audits = (lhr.audits ?? {}) as Record<string, LhAudit>;

  const scores: CategoryScores = {
    performance: pct(categories.performance?.score),
    accessibility: pct(categories.accessibility?.score),
    bestPractices: pct(categories['best-practices']?.score),
    seo: pct(categories.seo?.score),
  };

  const coreWebVitals: CoreWebVital[] = CWV_KEYS.map((key) => {
    const audit = audits[CWV_AUDIT_ID[key]];
    const numericValue = typeof audit?.numericValue === 'number' ? audit.numericValue : null;
    return {
      key,
      displayValue: audit?.displayValue ?? null,
      numericValue,
      // Legacy stored field: "passed" === the "good" band. Derived from the shared
      // web.dev thresholds (cwvBand) so there is ONE source of truth; the UI reads the
      // full 3-band verdict via cwvBand() directly.
      passed: numericValue === null ? null : cwvBand(key, numericValue) === 'good',
    };
  });

  // Top failing audits (worst first), excluding the CWV metric audits (own block).
  const issues: AuditIssue[] = Object.entries(audits)
    .map(([id, a]) => ({ id, score: a.score, title: a.title, description: a.description, mode: a.scoreDisplayMode }))
    .filter(
      (a) =>
        typeof a.score === 'number' &&
        a.score < 1 &&
        SCORED_MODES.has(a.mode ?? '') &&
        !CWV_AUDIT_IDS.has(a.id),
    )
    .sort((a, b) => (a.score as number) - (b.score as number) || a.id.localeCompare(b.id))
    .slice(0, MAX_ISSUES)
     
    .map((a) => ({ id: a.id, title: a.title ?? a.id, description: a.description, severity: severityOf(a.score as number) }));

  const byteWeight = audits['total-byte-weight'];
  // dom-size-insight is the Lighthouse v13 successor to the old `dom-size` audit.
  const dom = audits['dom-size-insight'] ?? audits['dom-size'];
  const domSize = typeof dom?.numericValue === 'number' ? Math.round(dom.numericValue) : null;
  const domSizeText =
    dom?.displayValue ??
    (domSize !== null ? `${domSize} ${dom?.numericUnit ?? 'elements'}` : null);

  return {
    scores,
    coreWebVitals,
    issues,
    pageSizeBytes: typeof byteWeight?.numericValue === 'number' ? byteWeight.numericValue : null,
    pageSizeText: byteWeight?.displayValue ?? null,
    domSize,
    domSizeText,
  };
}

/** On-Page composite (0..100): mean of SEO + Best-Practices. Null if either is absent. */
function onPageScore(scores: CategoryScores | null): number | null {
  if (!scores || scores.seo === null || scores.bestPractices === null) return null;
  return Math.round((scores.seo + scores.bestPractices) / 2);
}

// ─── PSI transport + assembly ────────────────────────────────────────────────────



export function psiUrl(url: string, strategy: 'mobile' | 'desktop', locale?: string): string {
  const params = new URLSearchParams({ url, strategy });
  for (const c of ['performance', 'accessibility', 'best-practices', 'seo']) {
    params.append('category', c);
  }
  if (locale) params.append('locale', locale);
  const key = process.env.PAGESPEED_API_KEY;
  if (key) params.append('key', key);
  return `${PSI_ENDPOINT}?${params.toString()}`;
}



interface StrategyFetch {
  parse: StrategyParse | null;
  error?: StrategyError;
}



async function fetchStrategy(
  url: string,
  strategy: 'mobile' | 'desktop',
  locale?: string,
): Promise<StrategyFetch> {
  const startedAt = Date.now();
  /** One grep-friendly line per failed strategy: {strategy, reason, elapsedMs, status?}. */
  const warn = (reason: StrategyError, status?: number) =>
    logWarn('pagespeed', 'strategy_failed', { strategy, reason, elapsedMs: Date.now() - startedAt, ...(status !== undefined ? { status } : {}) });
  try {
    const res = await fetch(psiUrl(url, strategy, locale), {
      signal: AbortSignal.timeout(PSI_TIMEOUT_MS[strategy]),
    });
    if (res.status === 429) {
       
      // indistinguishable from a site being down and INVISIBLE to ops. Keep the LOUD human alert
       
      console.error(
        `[pagespeed] PSI 429 QUOTA EXHAUSTED (strategy=${strategy}, locale=${locale ?? 'default'}). ` +
          `Set/rotate PAGESPEED_API_KEY or raise the PageSpeed Insights quota - the SEO tab is dark until then.`,
      );
      warn('quota', 429);
      return { parse: null, error: 'quota' };
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body) {
      warn('error', res.status);
      return { parse: null, error: 'error' };
    }
    const parse = parseStrategy(body);
    if (parse) return { parse };
    warn('error', res.status);
    return { parse: null, error: 'error' };
  } catch (err) {
    // AbortSignal.timeout rejects with a TimeoutError DOMException (some runtimes: AbortError).
    // Telling a timeout apart from a genuine transport error decides both the retry (below) and
    // the honest UI marker.
    const timedOut =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const reason: StrategyError = timedOut ? 'timeout' : 'error';
    warn(reason); // no HTTP status: the request never produced a response
    return { parse: null, error: reason };
  }
}



async function fetchStrategyResilient(
  url: string,
  strategy: 'mobile' | 'desktop',
  locale: string | undefined,
  legStartedAt: number,
): Promise<StrategyFetch> {
  const first = await fetchStrategy(url, strategy, locale);
  const elapsedMs = Date.now() - legStartedAt;
  if (!shouldRetryStrategy(first, elapsedMs, PSI_TIMEOUT_MS[strategy], PSI_LEG_BUDGET_MS)) return first;
  return fetchStrategy(url, strategy, locale);
}

export interface RunPagespeedOpts {
  /** Persist the real PSI strategy milestone for server-side status consumers. */
  onStage?: (stage: AuditStage) => void | Promise<void>;
}

/** One independently executable PSI unit. The audit orchestrator persists this strategy as soon
 * as it lands, without waiting for the sibling strategy or the site-derived units. */
export interface PagespeedStrategyResult {
  strategy: 'mobile' | 'desktop';
  ok: boolean;
  scores: CategoryScores | null;
  coreWebVitals: CoreWebVital[];
  issues: AuditIssue[];
  technical: PagespeedTechnical | null;
  error?: StrategyError;
}

/** Execute exactly one strategy with the existing bounded retry policy. A 429 remains terminal and
 * is never retried by fetchStrategyResilient. This function never throws. */
export async function runPagespeedStrategy(
  url: string,
  strategy: 'mobile' | 'desktop',
  locale?: string,
  opts?: RunPagespeedOpts,
): Promise<PagespeedStrategyResult> {
  const primaryLocale = locale ?? routing.defaultLocale;
  try {
    await opts?.onStage?.(strategy === 'mobile' ? 'pagespeed_mobile' : 'pagespeed_desktop');
    const fetched = await fetchStrategyResilient(url, strategy, primaryLocale, Date.now());
    if (!fetched.parse) {
      return {
        strategy,
        ok: false,
        scores: null,
        coreWebVitals: [],
        issues: [],
        technical: null,
        error: fetched.error ?? 'error',
      };
    }
    const parsed = fetched.parse;
    return {
      strategy,
      ok: true,
      scores: parsed.scores,
      coreWebVitals: parsed.coreWebVitals,
      issues: withLocalizedIssues(parsed.issues, primaryLocale),
      technical: {
        onPageScore: onPageScore(parsed.scores),
        pageSizeBytes: parsed.pageSizeBytes,
        pageSizeText: parsed.pageSizeText,
        domSize: parsed.domSize,
        domSizeText: parsed.domSizeText,
      },
    };
  } catch {
    return {
      strategy,
      ok: false,
      scores: null,
      coreWebVitals: [],
      issues: [],
      technical: null,
      error: 'error',
    };
  }
}



function withLocalizedIssues(primaryIssues: AuditIssue[], primaryLocale: string): AuditIssue[] {
  return primaryIssues.map((iss) => {
    const byLocale: Record<string, AuditIssueLocale> = {
      [primaryLocale]: { title: iss.title, description: iss.description },
    };
    return { ...iss, byLocale };
  });
}
