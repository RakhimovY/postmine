


import 'server-only';

import {
  runPagespeedStrategy,
  type PagespeedStrategyResult,
  type PagespeedTechnical,
} from '@/lib/services/pagespeed';
import { collectOnPageAndGeo } from '@/lib/services/site-audit';
import { scrapeWithChain } from '@/lib/services/scraper';
import { tavilyScraper } from '@/lib/services/tavily';
import { jinaScraper } from '@/lib/services/jina';
import { firecrawlScraper } from '@/lib/services/firecrawl';
import { createAdminSupabase } from '@/lib/services/supabase';
import { withLock, LockBusyError } from '@/lib/services/upstash';
import { logEvent, logWarn, logError } from '@/lib/log';
import {
  getAuditRowWithProgress as getAuditRow,
  upsertAuditRunning,
  saveAuditProgress,
  markAuditError,
  setAuditStage,
  auditRunProgress,
  publicSeoBlock,
  storeAuditProgress,
  type AuditRunProgress,
  type AuditRow,
} from './audit-mutations';
import type {
  AuditApiState,
  AuditStage,
  AuditStatus,
  SeoBlock,
  TechnicalBlock,
} from './audit-types';

const SCRAPERS = [tavilyScraper, jinaScraper, firecrawlScraper];

/** A done audit is reused (not re-run) for this long. */
export const AUDIT_FRESH_MS = 24 * 60 * 60 * 1000;

/** What GET returns / the column renders. 'no_project' = workspace has no parsed URL. */


// ─── pure helpers (unit-tested) ──────────────────────────────────────────────────

/** Merge the PSI-derived Technical fields into the on-page block from site-audit. */
export function mergeTechnical(
  site: TechnicalBlock,
  psi: PagespeedTechnical | null,
): TechnicalBlock {
  return {
    ...site,
    onPageScore: psi?.onPageScore ?? null,
    server: {
      ...site.server,
      pageSizeBytes: psi?.pageSizeBytes ?? null,
      pageSizeText: psi?.pageSizeText ?? null,
      domSize: psi?.domSize ?? null,
      domSizeText: psi?.domSizeText ?? null,
    },
  };
}

type AuditUnits = AuditApiState['units'];
type PsiStrategy = 'mobile' | 'desktop';
type PsiUnitState = AuditUnits['psi_mobile'];

export function initialAuditUnits(): AuditUnits {
  return {
    technical: { status: 'queued' },
    geo: { status: 'queued' },
    psi_mobile: { status: 'queued' },
    psi_desktop: { status: 'queued' },
  };
}

function isTerminalUnit(status: string): boolean {
  return status === 'done' || status === 'failed' || status === 'skipped';
}

function allUnitsTerminal(units: AuditUnits): boolean {
  return Object.values(units).every(({ status }) => isTerminalUnit(status));
}

function legacyUnits(row: AuditRow): AuditUnits {
  const seo = publicSeoBlock(row.seo);
  const psi = (strategy: PsiStrategy): PsiUnitState => {
    const scores = strategy === 'mobile' ? seo?.mobile : seo?.desktop;
    const reason = strategy === 'mobile' ? seo?.mobileError : seo?.desktopError;
    if (scores) return { status: 'done' };
    if (seo?.pending) return { status: 'retrying', ...(reason ? { reason } : {}) };
    if (reason) return { status: 'failed', reason };
    if (row.status === 'running') return { status: 'running' };
    return { status: 'failed', reason: 'error' };
  };
  const nonPsi = (present: boolean): { status: 'running' | 'done' | 'failed' } => {
    if (present) return { status: 'done' };
    return { status: row.status === 'running' ? 'running' : 'failed' };
  };
  return {
    technical: nonPsi(!!row.technical),
    geo: nonPsi(!!row.geo),
    psi_mobile: psi('mobile'),
    psi_desktop: psi('desktop'),
  };
}

/** Shape a DB row into the GET state. `null` row = a workspace+url with no audit yet. */
export function auditStateFromRow(row: AuditRow | null, url: string): AuditApiState {
  if (!row) {
    return {
      status: 'none',
      units: initialAuditUnits(),
      audit: null,
      lastAudited: null,
      stage: null,
      locale: null,
    };
  }
  const units = auditRunProgress(row.seo)?.units ?? legacyUnits(row);
  const aggregateStatus: AuditStatus =
    row.status === 'error' ? 'error' : allUnitsTerminal(units) ? 'done' : 'running';
  const seo = publicSeoBlock(row.seo);
  return {
    status: aggregateStatus,
    units,
    audit: {
      url: row.url ?? url,
      status: aggregateStatus,
      score: row.score,
      auditedAt: row.audited_at,
      seo,
      technical: row.technical,
      geo: row.geo,
      error: row.error,
    },
    lastAudited: row.audited_at,
    stage: row.stage,
    locale: row.locale,
  };
}

export function psiStateAfterAttempt(
  result: PagespeedStrategyResult,
  backgroundAttempt: boolean,
): PsiUnitState {
  if (result.ok) return { status: 'done' };
  const reason = result.error ?? 'error';
  if (!backgroundAttempt && reason !== 'quota') return { status: 'retrying', reason };
  return { status: 'failed', reason };
}

export function psiUnitsForPoll(
  state: AuditApiState,
): PsiStrategy[] {
  const strategies: PsiStrategy[] = [];
  for (const strategy of ['mobile', 'desktop'] as const) {
    const unit = strategy === 'mobile' ? state.units.psi_mobile : state.units.psi_desktop;
    if (unit.status === 'retrying' || unit.status === 'skipped') strategies.push(strategy);
  }
  return strategies;
}

/** A done audit younger than AUDIT_FRESH_MS is fresh (skip re-running). */
export function isFresh(row: AuditRow | null, nowMs: number): boolean {
  if (!row || row.status !== 'done' || !row.audited_at) return false;
  const at = Date.parse(row.audited_at);
  return Number.isFinite(at) && nowMs - at < AUDIT_FRESH_MS;
}



export const AUDIT_RUNNING_STALE_MS = 10 * 60 * 1000;

/** True when a 'running' audit row has not been touched inside the stale window (dead/reclaimable). */
export function isStaleRunningAudit(row: AuditRow, nowMs: number): boolean {
  if (row.status !== 'running') return false;
  if (!row.updated_at) return false;
  const at = Date.parse(row.updated_at);
  return Number.isFinite(at) && nowMs - at > AUDIT_RUNNING_STALE_MS;
}

/**
 * The begin decision: reuse the existing row (scheduled:false) rather than start a new run?
 * A LIVE 'running' audit is never double-started (even with force); a DEAD ('running' but stale)
 * row is reclaimable so a re-audit is not wedged PERMANENTLY behind a corpse (the F6b bug). A fresh
 * 'done' audit is reused unless the user forced a re-audit.
 */
export function shouldReuseAudit(row: AuditRow | null, force: boolean, nowMs: number): boolean {
  if (!row) return false;
  if (row.status === 'running' && !isStaleRunningAudit(row, nowMs)) return true;
  if (!force && isFresh(row, nowMs)) return true;
  return false;
}

// ─── IO (PSI + scrapers + DB) ────────────────────────────────────────────────────

export interface RunAuditOptions {
  runId?: string;
  /** The requesting user, for spend attribution of the issue translation (null when none). */
  userId?: string | null;
}

function cloneProgress(progress: AuditRunProgress): AuditRunProgress {
  return {
    ...progress,
    units: {
      technical: { ...progress.units.technical },
      geo: { ...progress.units.geo },
      psi_mobile: { ...progress.units.psi_mobile },
      psi_desktop: { ...progress.units.psi_desktop },
    },
    psiTechnical: { ...progress.psiTechnical },
    backgroundAttempts: { ...progress.backgroundAttempts },
  };
}

function psiUnitKey(strategy: PsiStrategy): 'psi_mobile' | 'psi_desktop' {
  return strategy === 'mobile' ? 'psi_mobile' : 'psi_desktop';
}

function blankSeo(): SeoBlock {
  return {
    mobile: null,
    desktop: null,
    coreWebVitals: [],
    coreWebVitalsDesktop: [],
    issues: [],
  };
}

function seoAfterPsiResult(
  current: SeoBlock | null,
  progress: AuditRunProgress,
  result: PagespeedStrategyResult,
  state: PsiUnitState,
): SeoBlock {
  const seo = { ...(current ?? blankSeo()) };
  if (result.strategy === 'mobile') {
    seo.mobile = result.scores;
    if (result.ok) {
      seo.coreWebVitals = result.coreWebVitals;
      seo.issues = result.issues;
    } else if (!seo.desktop) {
      seo.coreWebVitals = [];
      seo.issues = [];
    }
    delete seo.mobileError;
    if (state.status === 'failed') seo.mobileError = state.reason ?? 'error';
  } else {
    seo.desktop = result.scores;
    seo.coreWebVitalsDesktop = result.ok ? result.coreWebVitals : [];
    if (result.ok && progress.units.psi_mobile.status !== 'done') {
      seo.coreWebVitals = result.coreWebVitals;
      seo.issues = result.issues;
    }
    delete seo.desktopError;
    if (state.status === 'failed') seo.desktopError = state.reason ?? 'error';
  }

  const pending =
    progress.units.psi_mobile.status === 'retrying' ||
    progress.units.psi_desktop.status === 'retrying';
  if (pending) seo.pending = true;
  else delete seo.pending;
  return seo;
}

const AUDIT_CAS_ATTEMPTS = 4;

interface AuditMutation<T> {
  progress: AuditRunProgress;
  seo?: SeoBlock | null;
  technical?: TechnicalBlock | null;
  geo?: AuditRow['geo'];
  result?: T;
}

/**
 * Build a per-invocation serial persister. Cross-invocation safety comes from the stored sequence:
 * a zero-row compare-and-set means another unit landed first, so the mutation is replayed against a
 * fresh row. Mutation callbacks must be replay-safe and keep side effects in their returned result.
 */
export function createAuditPersister(
  projectId: string,
  runId: string,
  locale: string | undefined,
) {
  let chain: Promise<unknown> = Promise.resolve();
  return function persist<T = undefined>(
    mutate: (
      row: AuditRow,
      progress: AuditRunProgress,
      seo: SeoBlock | null,
    ) => AuditMutation<T> | Promise<AuditMutation<T>>,
  ): Promise<{ applied: boolean; result?: T }> {
    const operation = chain.then(async () => {
      for (let attempt = 0; attempt < AUDIT_CAS_ATTEMPTS; attempt += 1) {
        const row = await getAuditRow(projectId);
        const existing = row ? auditRunProgress(row.seo) : null;
        if (!row || row.status === 'error' || !existing || existing.runId !== runId) {
          return { applied: false };
        }

        const expectedSeq = existing.seq;
        const update = await mutate(
          row,
          cloneProgress(existing),
          publicSeoBlock(row.seo),
        );
        const progress = update.progress;
        progress.seq = expectedSeq + 1;
        const seo = update.seo === undefined ? publicSeoBlock(row.seo) : update.seo;
        const technicalBase =
          update.technical === undefined ? row.technical : update.technical;
        const psiTechnical =
          progress.psiTechnical.mobile ?? progress.psiTechnical.desktop;
        const technical = technicalBase
          ? mergeTechnical(technicalBase, psiTechnical)
          : technicalBase;
        const storedSeo = storeAuditProgress(seo, progress);
        const status = allUnitsTerminal(progress.units) ? 'done' : 'running';
        const score = seo?.mobile?.performance ?? seo?.desktop?.performance ?? null;
        const applied = await saveAuditProgress(projectId, runId, expectedSeq, {
          status,
          score,
          seo: storedSeo,
          technical,
          geo: update.geo === undefined ? row.geo : update.geo,
          locale: locale ?? row.locale,
          ...(status === 'done' ? { auditedAt: new Date().toISOString() } : {}),
        });
        if (applied) return { applied: true, result: update.result };
      }
      throw new Error(`audit_progress_conflict:${projectId}`);
    });
    chain = operation.catch(() => undefined);
    return operation;
  };
}

/**
 * Run four independent units concurrently and persist each unit as soon as it lands.
 * The parse markdown is shared by the Technical and GEO units when provided; the
 * scrape chain runs once only as a fallback when no copy exists.
 */
export async function runAndPersistAudit(
  workspaceId: string,
  projectId: string,
  url: string,
  markdown?: string,
  

  locale?: string,
  options: RunAuditOptions = {},
): Promise<void> {
  const setStage = async (stage: AuditStage) => {
    try {
      await setAuditStage(projectId, stage);
    } catch {
      /* milestone persistence is best-effort; audit results remain authoritative */
    }
  };

  const startedAt = Date.now();
  let activeRunId = options.runId;
  logEvent('audit', 'start', { projectId });
  try {
    const row = await getAuditRow(projectId);
    const currentProgress = row ? auditRunProgress(row.seo) : null;
    const runId = options.runId ?? currentProgress?.runId;
    activeRunId = runId;
    if (!row || !runId || currentProgress?.runId !== runId) {
      logWarn('audit', 'stale_run_skipped', { projectId });
      return;
    }
    const persist = createAuditPersister(projectId, runId, locale);


    const markdownPromise = (async () => {
      if (markdown !== undefined) return markdown;
      await setStage('loading_site');
      try {
        return (await scrapeWithChain(url, SCRAPERS, { feature: 'project_audit', userId: options.userId ?? null, workspaceId })).content;
      } catch {
        return '';
      }
    })();
    const sitePromise = markdownPromise.then((content) =>
      collectOnPageAndGeo(url, content, setStage),
    );

    const runSiteUnit = async (unit: 'technical' | 'geo') => {
      await persist((_row, progress) => {
        progress.units[unit] = { status: 'running' };
        return { progress };
      });
      try {
        const site = await sitePromise;
        await persist((_row, progress) => {
          progress.units[unit] = { status: 'done' };
          return unit === 'technical'
            ? { progress, technical: site.technical }
            : { progress, geo: site.geo };
        });
      } catch (err) {
        await persist((_row, progress) => {
          progress.units[unit] = { status: 'failed' };
          return { progress };
        });
        logError('audit', `${unit}_unit_error`, err, { projectId });
      }
    };

    const runPsiUnit = async (strategy: PsiStrategy) => {
      const key = psiUnitKey(strategy);
      await persist((_row, progress) => {
        progress.units[key] = { status: 'running' };
        return { progress };
      });
      const result = await runPagespeedStrategy(url, strategy, locale, {
        onStage: setStage,
      });
      const state = psiStateAfterAttempt(result, false);
      await persist((_row, progress, seo) => {
        progress.units[key] = state;
        progress.psiTechnical[strategy] = result.technical;
        const nextSeo = seoAfterPsiResult(seo, progress, result, state);
        return { progress, seo: nextSeo };
      });
    };

    const units: Promise<void>[] = [
      runSiteUnit('technical'),
      runSiteUnit('geo'),
    ];
      units.push(runPsiUnit('mobile'), runPsiUnit('desktop'));
    await Promise.all(units);
    logEvent('audit', 'done', {
      projectId,
      ms: Date.now() - startedAt,
    });
  } catch (err) {
    try {
      await markAuditError(
        projectId,
        err instanceof Error ? err.message : 'audit_failed',
        activeRunId,
      );
    } catch (markErr) {
      logError('audit', 'mark_error_failed', markErr, { projectId });
    }
    logError('audit', 'error', err, { projectId, ms: Date.now() - startedAt });
  }
}

/**
 * Fresh-budget PSI completion. The GET poll schedules only strategies whose own unit is retrying.
 * A background-attempt claim is persisted before the provider call; a killed invocation therefore
 * cannot cause unbounded Google retries. Both strategies, when needed, run concurrently.
 */
export async function completePendingPsi(
  projectId: string,
  url: string,
  scheduledRunId: string,
  locale?: string,
  requestedStrategies: PsiStrategy[] = ['mobile', 'desktop'],
): Promise<void> {
  const startedAt = Date.now();
  logEvent('audit', 'psi_bg_start', { projectId });
  try {
    const row = await getAuditRow(projectId);
    const existing = row ? auditRunProgress(row.seo) : null;
    if (!row || existing?.runId !== scheduledRunId) {
      logEvent('audit', 'psi_bg_stale_skip', {
        projectId,
        ms: Date.now() - startedAt,
      });
      return;
    }
    const persist = createAuditPersister(projectId, scheduledRunId, locale);
    const claim = await persist<PsiStrategy[]>((_row, progress) => {
      const claimed: PsiStrategy[] = [];
      for (const strategy of requestedStrategies) {
        const key = psiUnitKey(strategy);
        const unit = progress.units[key];
        if (unit.status !== 'retrying') continue;
        if (progress.backgroundAttempts[strategy] >= 1) {
          progress.units[key] = {
            status: 'failed',
            reason: unit.reason ?? 'error',
          };
          continue;
        }
        progress.backgroundAttempts[strategy] += 1;
        claimed.push(strategy);
      }
      return { progress, result: claimed };
    });
    const claimed = claim.result ?? [];

    await Promise.all(
      claimed.map(async (strategy) => {
        const key = psiUnitKey(strategy);
        const result = await runPagespeedStrategy(url, strategy, locale, {
          onStage: async (stage) => {
            try {
              await setAuditStage(projectId, stage);
            } catch {
              /* milestone persistence is best-effort; audit results remain authoritative */
            }
          },
        });
        const state = psiStateAfterAttempt(result, true);
        await persist((_current, progress, seo) => {
          progress.units[key] = state;
          progress.psiTechnical[strategy] = result.technical;
          return {
            progress,
            seo: seoAfterPsiResult(seo, progress, result, state),
          };
        });
      }),
    );
    logEvent('audit', 'psi_bg_done', {
      projectId,
      ms: Date.now() - startedAt,
      strategies: claimed.length,
    });
  } catch (err) {
    try {
      await markAuditError(
        projectId,
        err instanceof Error ? err.message : 'psi_background_failed',
        scheduledRunId,
      );
    } catch (markErr) {
      logError('audit', 'mark_error_failed', markErr, { projectId });
    }
    logError('audit', 'psi_bg_error', err, { projectId });
  }
}

 
async function projectUrl(projectId: string): Promise<string | null> {
  const admin = createAdminSupabase();
  const { data } = await admin.from('projects').select('url').eq('id', projectId).maybeSingle();
  return (data as { url: string | null } | null)?.url ?? null;
}

/** GET: the current audit state for a specific (owned) project. The route resolves ownership. */


export interface AuditPollResult {
  state: AuditApiState;
  psiWork: {
    runId: string;
    strategies: PsiStrategy[];
    url: string;
    locale: string | undefined;
  } | null;
}

/**
 * Read the poll state and prepare server-owned PSI work. Permanent users convert stored
 * skipped units (and legacy rows with genuinely missing strategies) into retrying units.
 */
export async function prepareAuditPoll(
  workspaceId: string,
  projectId: string,
): Promise<AuditPollResult> {
  const url = await projectUrl(projectId);
  if (!url) {
    return {
      state: {
        status: 'no_project',
        units: initialAuditUnits(),
        audit: null,
        lastAudited: null,
        stage: null,
        locale: null,
      },
      psiWork: null,
    };
  }
  let row = await getAuditRow(projectId);
  if (!row) return { state: auditStateFromRow(null, url), psiWork: null };

  let state = auditStateFromRow(row, url);

  const progress = auditRunProgress(row.seo);
  const publicSeo = publicSeoBlock(row.seo);
  const legacyMissing: PsiStrategy[] = !progress && row.status === 'done'
    ? (['mobile', 'desktop'] as const).filter((strategy) => {
        const value = strategy === 'mobile' ? publicSeo?.mobile : publicSeo?.desktop;
        const error =
          strategy === 'mobile' ? publicSeo?.mobileError : publicSeo?.desktopError;
        return value == null && !error;
      })
    : [];
  const polled = psiUnitsForPoll(state);
  const toQueue = [...new Set([...polled, ...legacyMissing])];
  const needsInitialization =
    toQueue.length > 0 &&
    (legacyMissing.length > 0 ||
      toQueue.some((strategy) => {
        const unit =
          strategy === 'mobile' ? state.units.psi_mobile : state.units.psi_desktop;
        return unit.status === 'skipped';
      }));

  if (needsInitialization) {
    const runId = crypto.randomUUID();
    const units = progress ? cloneProgress(progress).units : legacyUnits(row);
    for (const strategy of toQueue) {
      units[psiUnitKey(strategy)] = { status: 'retrying' };
    }
    const nextProgress: AuditRunProgress = {
      runId,
      seq: 0,
      units,
      psiTechnical: { mobile: null, desktop: null },
      backgroundAttempts: { mobile: 0, desktop: 0 },
    };
    await upsertAuditRunning(
      workspaceId,
      projectId,
      url,
      storeAuditProgress(publicSeo, nextProgress),
    );
    row = (await getAuditRow(projectId)) ?? row;
    state = auditStateFromRow(row, url);
  }

  const activeProgress = auditRunProgress(row.seo);
  const strategies = psiUnitsForPoll(state).filter((strategy) =>
    toQueue.includes(strategy),
  );
  return {
    state,
    psiWork:
      activeProgress && strategies.length > 0
        ? {
            runId: activeProgress.runId,
            strategies,
            url,
            locale: state.locale ?? undefined,
          }
        : null,
  };
}

/** Lock TTL for the audit begin decision - short (the read+decide+upsert is fast). */
const AUDIT_BEGIN_LOCK_TTL_SEC = 30;

/** Injectable lock so the single-flight orchestration is unit-tested deterministically. */
export interface AuditBeginDeps {
  withLock?: typeof withLock;
}

export interface AuditBeginResult {
  scheduled: boolean;
  workspaceId?: string;
  projectId?: string;
  url?: string;
  runId?: string;
  state: AuditApiState;
}



export async function beginAuditIfStale(
  workspaceId: string,
  projectId: string,
  force = false,
  deps: AuditBeginDeps = { withLock },
): Promise<AuditBeginResult> {
  const url = await projectUrl(projectId);
  if (!url) {
    return {
      scheduled: false,
      state: {
        status: 'no_project',
        units: initialAuditUnits(),
        audit: null,
        lastAudited: null,
        stage: null,
        locale: null,
      },
    };
  }

  try {
    const beginWithLock = deps.withLock ?? withLock;
    return await beginWithLock(`audit:begin:${projectId}`, AUDIT_BEGIN_LOCK_TTL_SEC, async () => {
      const row = await getAuditRow(projectId);
       
      // it no longer wedges audits permanently even without force. A LIVE run is still never
      // double-started; a fresh done audit is still reused unless forced.
      if (shouldReuseAudit(row, force, Date.now())) {
        return { scheduled: false, state: auditStateFromRow(row, url) };
      }

      const runId = crypto.randomUUID();
      const progress: AuditRunProgress = {
        runId,
        seq: 0,
        units: initialAuditUnits(),
        psiTechnical: { mobile: null, desktop: null },
        backgroundAttempts: { mobile: 0, desktop: 0 },
      };
      await upsertAuditRunning(
        workspaceId,
        projectId,
        url,
        storeAuditProgress(row?.seo ?? null, progress),
      );
      const running = await getAuditRow(projectId);
      return {
        scheduled: true,
        workspaceId,
        projectId,
        url,
        runId,
        state: auditStateFromRow(running, url),
      };
    });
  } catch (err) {
    // Another begin holds the lock: do NOT double-start; report the current state.
    if (err instanceof LockBusyError) {
      const row = await getAuditRow(projectId);
      return { scheduled: false, state: auditStateFromRow(row, url) };
    }
    throw err;
  }
}
