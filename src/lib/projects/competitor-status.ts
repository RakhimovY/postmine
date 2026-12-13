


import 'server-only';
import { resolveRedis, withLock, LockBusyError } from '@/lib/services/upstash';
import { createAdminSupabase } from '@/lib/services/supabase';
import { productProfileSchema, type ProductProfile } from './project-body-schema';
import { generateCompetitorAnalysis } from './competitor-analysis';
import { upsertProjectDocument, getProjectDocumentMeta, WorkspaceNotFoundError } from './mutations';
import { getDefaultProject, ProjectNotFoundError } from './resolve';
import { COMPETITOR_ANALYSIS_PLACEHOLDER, isRealCompetitorDossier } from './doc-engine';
import { docPersistFields } from '@/lib/entitlements';
import type { RedisLike } from '@/lib/x-gateway/types';
import type { Competitor, CompetitorRelationship } from '@/lib/services/competitors';

// ─── status model ───────────────────────────────────────────────────────────────

export type CompetitorStatus = 'generating' | 'ready' | 'failed';

export interface CompetitorStatusRecord {
  status: CompetitorStatus;
  /** epoch ms the status was set (for the stale-generating check). */
  at: number;
}

const STATUS_PREFIX = 'compstatus:';
const STATUS_TTL_SEC = 24 * 60 * 60;
/** A 'generating' older than this is assumed dead and is retriable. */
export const STALE_GENERATING_MS = 5 * 60 * 1000;

function statusKey(projectId: string): string {
  return `${STATUS_PREFIX}${projectId}`;
}

export async function getCompetitorStatus(
  projectId: string,
  redis: RedisLike | null = resolveRedis<RedisLike>(),
): Promise<CompetitorStatusRecord | null> {
  if (!redis) return null;
  try {
    const rec = await redis.get<CompetitorStatusRecord>(statusKey(projectId));
    return rec && typeof rec === 'object' && 'status' in rec ? rec : null;
  } catch (err) {
    console.warn('[competitor-status] read failed:', err);
    return null;
  }
}

export async function setCompetitorStatus(
  projectId: string,
  status: CompetitorStatus,
  redis: RedisLike | null = resolveRedis<RedisLike>(),
  now: () => number = () => Date.now(),
): Promise<void> {
  if (!redis) return;
  try {
    await redis.set(statusKey(projectId), { status, at: now() }, { ex: STATUS_TTL_SEC });
  } catch (err) {
    console.warn('[competitor-status] write failed:', err);
  }
}



export async function clearCompetitorStatus(
  projectId: string,
  redis: RedisLike | null = resolveRedis<RedisLike>(),
): Promise<void> {
  if (!redis) return;
  try {
    const del = (redis as { del?: (key: string) => Promise<unknown> }).del;
    if (typeof del === 'function') {
      await del.call(redis, statusKey(projectId));
    } else {
      await redis.set(statusKey(projectId), { cleared: true }, { ex: STATUS_TTL_SEC });
    }
  } catch (err) {
    console.warn('[competitor-status] clear failed:', err);
  }
}

export interface InvalidateDossierDeps {
  redis: RedisLike | null;
  getDocMeta: typeof getProjectDocumentMeta;
  persistPlaceholder: (workspaceId: string, projectId: string, contentMd: string) => Promise<void>;
}



export async function invalidateCompetitorDossier(
  workspaceId: string,
  projectId: string,
  deps: Partial<InvalidateDossierDeps> = {},
): Promise<void> {
  const redis = deps.redis ?? resolveRedis<RedisLike>();
  const getDocMeta = deps.getDocMeta ?? getProjectDocumentMeta;
  const persistPlaceholder =
    deps.persistPlaceholder ??
    ((ws: string, pid: string, contentMd: string) => {
      const { title, isFree } = docPersistFields('competitor_analysis');
      return upsertProjectDocument(ws, pid, 'competitor_analysis', title, contentMd, isFree);
    });

  await clearCompetitorStatus(projectId, redis);
  const meta = await getDocMeta(projectId, 'competitor_analysis');
  if (meta && !meta.is_edited && isRealCompetitorDossier(meta.content_md)) {
    await persistPlaceholder(workspaceId, projectId, COMPETITOR_ANALYSIS_PLACEHOLDER);
  }
}

/** True when a stored 'generating' has exceeded the stale window (its run died). */
export function isStaleGenerating(rec: CompetitorStatusRecord | null, nowMs: number): boolean {
  return !!rec && rec.status === 'generating' && nowMs - rec.at > STALE_GENERATING_MS;
}

/**
 * Does (project, competitor_analysis) need a (re)generation given its status?
 *   - never generated (null)         -> yes
 *   - ready                          -> no
 *   - failed                         -> yes (retriable)
 *   - generating (fresh)             -> no (a run is in flight)
 *   - generating (stale)             -> yes (the prior run died)
 */
export function needsGeneration(rec: CompetitorStatusRecord | null, nowMs: number): boolean {
  if (!rec) return true;
  if (rec.status === 'ready') return false;
  if (rec.status === 'failed') return true;
  return isStaleGenerating(rec, nowMs);
}

// ─── job orchestration ──────────────────────────────────────────────────────────

/** Everything the job needs, gathered for one project. */
export interface CompetitorJobContext {
  profile: ProductProfile;
  foundationMd: string;
  competitors: Competitor[];
}

export interface CompetitorJobDeps {
  redis: RedisLike | null;
  loadContext: (projectId: string) => Promise<CompetitorJobContext | null>;
  generate: (ctx: CompetitorJobContext, workspaceId: string) => Promise<string>;
  persist: (workspaceId: string, projectId: string, contentMd: string) => Promise<void>;
  

  isEdited: (projectId: string) => Promise<boolean>;
  lock: typeof withLock;
  now: () => number;
}

const NO_COMPETITORS_DOC = `# Competitor Analysis

No competitors were discovered for this project yet. Add rivals in the project panel, or re-run the scan, and your dossiers will generate here.
`;

function defaultLoadContext(projectId: string): Promise<CompetitorJobContext | null> {
  return (async () => {
    const admin = createAdminSupabase();

    const [{ data: profileRow }, { data: docRow }, { data: compRows }] = await Promise.all([
      admin.from('project_profiles').select('*').eq('project_id', projectId).maybeSingle(),
      admin
        .from('project_documents')
        .select('content_md')
        .eq('project_id', projectId)
        .eq('kind', 'product_information')
        .maybeSingle(),
      admin
        .from('project_competitors')
        .select('*')
        .eq('project_id', projectId)
        .order('rank', { ascending: true }),
    ]);

    if (!profileRow) return null;

    // Reconstruct a ProductProfile from the stored columns (defaults fill any gaps).
    const profile = productProfileSchema.parse(profileRow);
    const foundationMd = (docRow?.content_md as string | null) ?? '';
    const competitors: Competitor[] = (compRows ?? []).map((c, i) => {
      const reason = (c.reason as string | null) ?? '';
      const relationship = Object.hasOwn(c, 'relationship_class')
        ? (c.relationship_class as CompetitorRelationship | null)
        : undefined;
      return {
        url: (c.url as string | null) ?? '',
        name: (c.name as string | null) ?? '',
        reason,
        evidence: relationship ? reason : undefined,
        relationship,
        rank: (c.rank as number | null) ?? i + 1,
      };
    });

    return { profile, foundationMd, competitors };
  })();
}

function defaultDeps(): CompetitorJobDeps {
  return {
    redis: resolveRedis<RedisLike>(),
    loadContext: defaultLoadContext,
    generate: (ctx, workspaceId) =>
      ctx.competitors.filter((c) => c.url).length === 0
        ? Promise.resolve(NO_COMPETITORS_DOC)
        : generateCompetitorAnalysis({
            profile: ctx.profile,
            foundationMd: ctx.foundationMd,
            competitors: ctx.competitors.filter((c) => c.url),
            workspaceId,
          }),
    persist: (workspaceId, projectId, contentMd) => {
       
      const { title, isFree } = docPersistFields('competitor_analysis');
      return upsertProjectDocument(workspaceId, projectId, 'competitor_analysis', title, contentMd, isFree);
    },
    isEdited: async (projectId) => {
      const meta = await getProjectDocumentMeta(projectId, 'competitor_analysis');
      return meta?.is_edited ?? false;
    },
    lock: withLock,
    now: () => Date.now(),
  };
}

export interface RunResult {
  generated: boolean;
  reason?: 'skipped_ready' | 'skipped_edited' | 'skipped_in_flight' | 'locked' | 'no_profile' | 'failed';
}

/**
 * Generate (or skip) the competitor_analysis doc for one project. Idempotent + race-safe:
 * a per-project lock (fail-fast) plus a status re-check inside the lock mean concurrent
 * on-pay + first-open triggers do not double-generate. Sets status ready/failed.
 */
export async function runCompetitorAnalysisJob(
  workspaceId: string,
  projectId: string,
  deps: Partial<CompetitorJobDeps> = {},
): Promise<RunResult> {
  const d = { ...defaultDeps(), ...deps };

  try {
    return await d.lock(`compgen:${projectId}`, 120, async () => {
      // Re-check inside the lock: a concurrent run may have just finished.
      const rec = await getCompetitorStatus(projectId, d.redis);
      if (!needsGeneration(rec, d.now())) {
        return { generated: false, reason: 'skipped_ready' as const };
      }

      // F5: a MANUALLY EDITED dossier is sacred - never regenerate over a user's edit, even
      // when a Redis lapse / on-pay event would otherwise trigger a run. Mark ready and skip.
      if (await d.isEdited(projectId)) {
        await setCompetitorStatus(projectId, 'ready', d.redis, d.now);
        return { generated: false, reason: 'skipped_edited' as const };
      }

      await setCompetitorStatus(projectId, 'generating', d.redis, d.now);

      try {
        const ctx = await d.loadContext(projectId);
        if (!ctx) {
          await setCompetitorStatus(projectId, 'failed', d.redis, d.now);
          return { generated: false, reason: 'no_profile' as const };
        }
        const contentMd = await d.generate(ctx, workspaceId);
        await d.persist(workspaceId, projectId, contentMd);
        await setCompetitorStatus(projectId, 'ready', d.redis, d.now);
        return { generated: true };
      } catch (err) {
        console.error(`[competitor-status] generation failed for ${projectId}:`, err);
        await setCompetitorStatus(projectId, 'failed', d.redis, d.now);
        return { generated: false, reason: 'failed' as const };
      }
    });
  } catch (err) {
    if (err instanceof LockBusyError) {
      return { generated: false, reason: 'locked' };
    }
    throw err;
  }
}

// ─── on-pay trigger ──────────────────────────────────────────────────────────────

/** Polar subscription events that, with an entitling status, mean "access just granted". */
const ENTITLING_EVENTS = new Set([
  'subscription.created',
  'subscription.updated',
  'subscription.active',
  'subscription.uncanceled',
]);

/** Decide whether an applied Polar event should pre-warm competitor_analysis. */
export function shouldGenerateOnPay(eventType: string, status: string): boolean {
  return ENTITLING_EVENTS.has(eventType) && (status === 'active' || status === 'trialing');
}

export interface OnPayDeps {
  resolveProject: (userId: string) => Promise<{ workspaceId: string; projectId: string } | null>;
  run: (workspaceId: string, projectId: string) => Promise<RunResult>;
}

function defaultOnPayDeps(): OnPayDeps {
  return {
    resolveProject: async (userId) => {
      try {
        return await getDefaultProject(userId);
      } catch (err) {
        if (err instanceof WorkspaceNotFoundError || err instanceof ProjectNotFoundError) return null;
        throw err;
      }
    },
    run: (workspaceId, projectId) => runCompetitorAnalysisJob(workspaceId, projectId),
  };
}

/**
 * On pay, pre-warm competitor_analysis for the payer's DEFAULT project (checkout carries
 * userId, not a projectId; the default = the primary project of the oldest owned workspace).
 * The user's other projects generate lazily on first open. Never throws into the webhook.
 */
export async function triggerCompetitorAnalysisForUser(
  userId: string,
  deps: Partial<OnPayDeps> = {},
): Promise<RunResult | null> {
  const d = { ...defaultOnPayDeps(), ...deps };
  try {
    const resolved = await d.resolveProject(userId);
    if (!resolved) return null;
    return await d.run(resolved.workspaceId, resolved.projectId);
  } catch (err) {
    console.error('[competitor-status] on-pay trigger failed:', err);
    return null;
  }
}
