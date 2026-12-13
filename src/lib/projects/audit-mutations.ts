


import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import type {
  AuditApiState,
  GeoBlock,
  SeoBlock,
  TechnicalBlock,
} from './audit-types';
import type { PagespeedTechnical } from '@/lib/services/pagespeed';

export interface AuditRunProgress {
  runId: string;
  /** Monotonic compare-and-set token for whole-row progressive writes. */
  seq: number;
  units: AuditApiState['units'];
  psiTechnical: {
    mobile: PagespeedTechnical | null;
    desktop: PagespeedTechnical | null;
  };
  /** A claimed background attempt is persisted before the provider call, bounding retries even
   * when an invocation is killed after it starts. */
  backgroundAttempts: {
    mobile: number;
    desktop: number;
  };
}

export type StoredSeoBlock = SeoBlock & {
  __auditUnits?: AuditRunProgress;
};

export function auditRunProgress(seo: SeoBlock | null): AuditRunProgress | null {
  return (seo as StoredSeoBlock | null)?.__auditUnits ?? null;
}

export function publicSeoBlock(seo: SeoBlock | null): SeoBlock | null {
  if (!seo) return null;
  const publicSeo = { ...seo } as StoredSeoBlock;
  delete publicSeo.__auditUnits;
  return publicSeo;
}

export function storeAuditProgress(
  seo: SeoBlock | null,
  progress: AuditRunProgress,
): StoredSeoBlock {
  return {
    ...(publicSeoBlock(seo) ?? {
      mobile: null,
      desktop: null,
      coreWebVitals: [],
      coreWebVitalsDesktop: [],
      issues: [],
    }),
    __auditUnits: progress,
  };
}

/** The raw project_audit_results row (snake_case as stored). */
export interface AuditRow {
  workspace_id: string;
  url: string | null;
  status: string;
  /** Current server-side audit milestone exposed through status readers. */
  stage: string | null;
   
  locale: string | null;
  score: number | null;
  seo: StoredSeoBlock | null;
  technical: TechnicalBlock | null;
  geo: GeoBlock | null;
  error: string | null;
  audited_at: string | null;
   
  updated_at: string | null;
}

const COLUMNS = 'workspace_id, url, status, stage, locale, score, seo, technical, geo, error, audited_at, updated_at';

async function readAuditRow(projectId: string): Promise<AuditRow | null> {
  const admin = createAdminSupabase();
  const { data, error } = await admin
    .from('project_audit_results')
    .select(COLUMNS)
    .eq('project_id', projectId)
    .maybeSingle();
  if (error) throw new Error(`getAuditRow(${projectId}): ${error.message}`);
  return (data as AuditRow | null) ?? null;
}

/** Read a row for normal consumers. Internal unit metadata never leaks into public/cache callers. */
export async function getAuditRow(projectId: string): Promise<AuditRow | null> {
  const row = await readAuditRow(projectId);
  return row ? { ...row, seo: publicSeoBlock(row.seo) } : null;
}

/** Audit orchestration only: read the stored run identity and unit metadata. */
export async function getAuditRowWithProgress(
  projectId: string,
): Promise<AuditRow | null> {
  return readAuditRow(projectId);
}

/**
 * Mark the project's audit 'running' (upsert on project_id). Stamps both workspace_id and
 * project_id (composite FK) and optionally embeds the new run's unit metadata in SEO jsonb.
 * Technical/GEO and the public SEO fields stay visible while their replacement units run.
 */
export async function upsertAuditRunning(
  workspaceId: string,
  projectId: string,
  url: string,
  seo?: StoredSeoBlock,
): Promise<void> {
  const admin = createAdminSupabase();
  const row = {
    workspace_id: workspaceId,
    project_id: projectId,
    url,
    status: 'running',
    stage: null,
    error: null,
    ...(seo ? { seo } : {}),
  };
  const { error } = await admin
    .from('project_audit_results')
    .upsert(
      row,
      { onConflict: 'project_id' },
    );
  if (error) throw new Error(`upsertAuditRunning(${projectId}): ${error.message}`);
}

/** Persist the current audit milestone for status consumers. */
export async function setAuditStage(projectId: string, stage: string): Promise<void> {
  const admin = createAdminSupabase();
  const { error } = await admin
    .from('project_audit_results')
    .update({ stage })
    .eq('project_id', projectId);
  if (error) throw new Error(`setAuditStage(${projectId}): ${error.message}`);
}

/**
 * Compare-and-set one progressive audit snapshot. The UPDATE is keyed on project, run, and the
 * monotonic sequence embedded in SEO jsonb. A same-run writer that read an older snapshot therefore
 * matches zero rows instead of clobbering a unit that landed in another invocation. The persister
 * re-reads and replays that unit mutation on a zero-row match.
 */
export async function saveAuditProgress(
  projectId: string,
  expectedRunId: string,
  expectedSeq: number,
  payload: {
    status: 'running' | 'done';
    score: number | null;
    seo: StoredSeoBlock;
    technical: TechnicalBlock | null;
    geo: GeoBlock | null;
    locale: string | null;
    auditedAt?: string;
  },
): Promise<boolean> {
  const admin = createAdminSupabase();
  const update = {
    status: payload.status,
    score: payload.score,
    seo: payload.seo,
    technical: payload.technical,
    geo: payload.geo,
    locale: payload.locale,
    error: null,
    ...(payload.status === 'done'
      ? { stage: null, audited_at: payload.auditedAt ?? new Date().toISOString() }
      : {}),
  };
  const { data, error } = await admin
    .from('project_audit_results')
    .update(update)
    .eq('project_id', projectId)
    .eq('seo->__auditUnits->>runId', expectedRunId)
    .eq('seo->__auditUnits->>seq', String(expectedSeq))
    .select('project_id');
  if (error) throw new Error(`saveAuditProgress(${projectId}): ${error.message}`);
  return (data?.length ?? 0) > 0;
}


/** Flag the active audit run as errored (keeps any previously stored blocks). */
export async function markAuditError(
  projectId: string,
  message: string,
  expectedRunId?: string,
): Promise<boolean> {
  const admin = createAdminSupabase();
  const errorMessage = message.slice(0, 500);
  if (!expectedRunId) {
    const { data, error } = await admin
      .from('project_audit_results')
      .update({ status: 'error', stage: null, error: errorMessage })
      .eq('project_id', projectId)
      .select('project_id');
    if (error) throw new Error(`markAuditError(${projectId}): ${error.message}`);
    return (data?.length ?? 0) > 0;
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const row = await getAuditRowWithProgress(projectId);
    const progress = auditRunProgress(row?.seo ?? null);
    if (!row || !progress || progress.runId !== expectedRunId) return false;
    if (row.status === 'error') return true;

    const expectedSeq = progress.seq;
    const seo = storeAuditProgress(publicSeoBlock(row.seo), {
      ...progress,
      seq: expectedSeq + 1,
    });
    const { data, error } = await admin
      .from('project_audit_results')
      .update({
        status: 'error',
        stage: null,
        error: errorMessage,
        seo,
      })
      .eq('project_id', projectId)
      .eq('seo->__auditUnits->>runId', expectedRunId)
      .eq('seo->__auditUnits->>seq', String(expectedSeq))
      .select('project_id');
    if (error) throw new Error(`markAuditError(${projectId}): ${error.message}`);
    if ((data?.length ?? 0) > 0) return true;
  }
  throw new Error(`markAuditError(${projectId}): compare-and-set exhausted`);
}
