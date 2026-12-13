


import 'server-only';

import { createHash } from 'node:crypto';

import { logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { resolveServerAuth, type ResolvedServerUser } from '@/lib/services/supabase-server';
import { getDefaultWorkspace } from '@/lib/workspace';

import { parseAccountOverviewCsv } from './csv-parse';
import { rpc, XAnalyticsStorageError } from './db';
import type { CsvCellOutcome, CsvField, CsvRow, CsvValidationError } from './types';

/** Route body limit for the CSV text. A daily export is a few KB; a year is still far below. */
export const CSV_MAX_BYTES = 512 * 1024;

export interface CsvAccount {
  socialAccountId: string;
  workspaceId: string;
  userId: string;
  xUserId: string;
  handle: string;
  timezone: string | null;
}

export type CsvAccountChoice = { socialAccountId: string; handle: string };

type SessionWorkspace = { kind: 'unauthorized' } | { kind: 'ok'; userId: string; workspaceId: string; timezone: string | null };



export async function sessionWorkspace(verifiedUser?: ResolvedServerUser): Promise<SessionWorkspace> {
  const user = verifiedUser ?? (await resolveServerAuth()).user;
  if (!user) return { kind: 'unauthorized' };
  const workspace = await getDefaultWorkspace(user.id);
  return { kind: 'ok', userId: user.id, workspaceId: workspace.id, timezone: workspace.timezone };
}

interface SocialAccountRow { id: string; account_ref: string | null; meta: unknown }

function xUserIdOf(meta: unknown): string | null {
  const value = meta && typeof meta === 'object' ? (meta as Record<string, unknown>).xUserId : null;
  return typeof value === 'string' && /^[0-9]+$/.test(value) ? value : null;
}

async function connectedXAccounts(workspaceId: string): Promise<SocialAccountRow[]> {
  const { data, error } = await createAdminSupabase()
    .from('social_accounts')
    .select('id,account_ref,meta')
    .eq('workspace_id', workspaceId)
    .eq('platform', 'x')
    .is('disconnected_at', null);
  if (error) throw new XAnalyticsStorageError('social_accounts', error.message);
  return (data ?? []).filter((row) => xUserIdOf(row.meta) !== null);
}

/** JSON body of a CSV route, refused above the size limit before parsing. */
export async function readCsvRequestBody(request: Request): Promise<Record<string, unknown> | 'too_large' | 'invalid'> {
  const limit = CSV_MAX_BYTES + 4096;
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > limit) return 'too_large';
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > limit) return 'too_large';
  try {
    const body: unknown = JSON.parse(text);
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : 'invalid';
  } catch {
    return 'invalid';
  }
}

/**
 * Accepts only a social_account_id of the SESSION workspace that is a connected X account with
 * meta.xUserId; anything else (another workspace's id, a disconnected or non-X account) is
 * not_found, indistinguishable from an unknown id.
 */
export async function resolveCsvAccount(socialAccountId: string, verifiedUser?: ResolvedServerUser): Promise<{ kind: 'unauthorized' } | { kind: 'not_found' } | { kind: 'ok'; account: CsvAccount }> {
  const session = await sessionWorkspace(verifiedUser);
  if (session.kind !== 'ok') return session;
  const row = (await connectedXAccounts(session.workspaceId)).find((candidate) => candidate.id === socialAccountId);
  if (!row) return { kind: 'not_found' };
  return {
    kind: 'ok',
    account: {
      socialAccountId: row.id,
      workspaceId: session.workspaceId,
      userId: session.userId,
      xUserId: xUserIdOf(row.meta)!,
      handle: (row.account_ref ?? '').replace(/^@/, ''),
      timezone: session.timezone,
    },
  };
}

interface ApplyCell {
  date: string;
  field: CsvField;
  value: number;
  partial: boolean;
  previous: number | null;
  previousPartial: boolean | null;
  outcome: CsvCellOutcome;
}

interface ApplyResult {
  applied: boolean;
  noop: boolean;
  sameFile: boolean;
  importId: string | null;
  partialFrom: string;
  changed: number;
  cells: ApplyCell[];
}

export type DateOverlap = 'new' | 'same' | 'update' | 'kept-partial';

export interface CsvPreviewDate {
  date: string;
  partial: boolean;
  overlap: DateOverlap;
  fields: Partial<Record<CsvField, { value: number; previous: number | null; outcome: CsvCellOutcome }>>;
}

export interface CreatePostWarning {
  date: string;
  fileValue: number;
  /** Own posts+replies stored for this date as a UTC day: approximate, the source timezone is unconfirmed. */
  storedValue: number;
}

export interface CsvSummary {
  account: CsvAccountChoice;
  dateFrom: string;
  dateTo: string;
  rowCount: number;
  fields: CsvField[];
  partialDates: string[];
  sameFile: boolean;
  noop: boolean;
  changed: number;
  dates: CsvPreviewDate[];
  createPostWarnings: CreatePostWarning[];
  sourceTimezone: 'unconfirmed';
}

export type CsvResult =
  | { ok: false; errors: CsvValidationError[] }
  | ({ ok: true; importId: string | null; applied: boolean } & CsvSummary);

export function fileSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function overlapOf(outcomes: CsvCellOutcome[]): DateOverlap {
  if (outcomes.includes('update')) return 'update';
  if (outcomes.includes('new')) return 'new';
  if (outcomes.includes('kept')) return 'kept-partial';
  return 'same';
}
/**
 * The Create Post comparison is ADVISORY and is read after the apply has committed. A failure must not turn a committed
 * import into a reported failure (the caller would lose the applied result, its importId and Undo): the warnings are
 * omitted and the failure is logged with the workspace and error name only.
 */
async function advisoryDayPostCounts(account: CsvAccount, rows: CsvRow[]): Promise<{ day: string; complete: boolean; posts: number }[]> {
  if (rows.length === 0) return [];
  try {
    return await rpc<{ day: string; complete: boolean; posts: number }[]>(
      createAdminSupabase(), 'x_analytics_day_post_counts',
      { p_workspace: account.workspaceId, p_x: account.xUserId, p_dates: rows.map((row) => row.date) },
    );
  } catch (error) {
    logWarn('x-analytics', 'csv_create_post_read_failed', { workspaceId: account.workspaceId, error: error instanceof Error ? error.name : 'unknown' });
    return [];
  }
}

async function summarize(account: CsvAccount, rows: CsvRow[], fields: CsvField[], result: ApplyResult): Promise<CsvSummary> {
  const byDate = new Map<string, CsvPreviewDate>();
  for (const cell of result.cells) {
    const entry = byDate.get(cell.date) ?? { date: cell.date, partial: cell.partial, overlap: 'same', fields: {} };
    entry.fields[cell.field] = { value: cell.value, previous: cell.previous, outcome: cell.outcome };
    byDate.set(cell.date, entry);
  }
  for (const entry of byDate.values()) {
    entry.overlap = overlapOf(Object.values(entry.fields).map((field) => field!.outcome));
  }
  const withCreatePost = rows.filter((row) => row.values.create_post !== undefined);
  const counts = await advisoryDayPostCounts(account, withCreatePost);
  const createPostWarnings: CreatePostWarning[] = [];
  for (const count of counts) {
    const fileValue = withCreatePost.find((row) => row.date === count.day)?.values.create_post;
    if (count.complete && fileValue !== undefined && fileValue !== count.posts) {
      createPostWarnings.push({ date: count.day, fileValue, storedValue: count.posts });
    }
  }
  const dates = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  return {
    account: { socialAccountId: account.socialAccountId, handle: account.handle },
    dateFrom: rows[0]!.date,
    dateTo: rows[rows.length - 1]!.date,
    rowCount: rows.length,
    fields,
    partialDates: rows.filter((row) => row.date >= result.partialFrom).map((row) => row.date),
    sameFile: result.sameFile,
    noop: result.noop,
    changed: result.changed,
    dates,
    createPostWarnings,
    sourceTimezone: 'unconfirmed',
  };
}

/** Parses, then previews (dryRun) or applies the file for the resolved account. */
export async function applyCsv(account: CsvAccount, text: string, dryRun: boolean): Promise<CsvResult> {
  const parsed = parseAccountOverviewCsv(text);
  if (!parsed.ok) return parsed;
  if (parsed.rows.every((row) => Object.keys(row.values).length === 0)) {
    return { ok: false, errors: [{ code: 'no_rows', line: null, column: null }] };
  }
  const result = await rpc<ApplyResult>(createAdminSupabase(), 'x_csv_apply', {
    p_workspace: account.workspaceId,
    p_x: account.xUserId,
    p_social_account: account.socialAccountId,
    p_user: account.userId,
    p_sha: fileSha256(text),
    p_rows: parsed.rows,
    p_timezone: account.timezone,
    p_dry_run: dryRun,
  });
  return { ok: true, importId: result.importId, applied: result.applied, ...(await summarize(account, parsed.rows, parsed.fields, result)) };
}

export type UndoResult = { status: 'undone' | 'noop' | 'none' | 'blocked' | 'not_found'; importId: string | null };

/** Undo one import of the account (null = its latest applied import). */
export async function undoCsvImport(account: CsvAccount, importId: string | null): Promise<UndoResult> {
  try {
    return await rpc<UndoResult>(createAdminSupabase(), 'x_csv_undo', {
      p_workspace: account.workspaceId, p_x: account.xUserId, p_import: importId,
    });
  } catch (error) {
    if (error instanceof XAnalyticsStorageError && error.dbMessage.includes('x_csv_import_not_found')) {
      return { status: 'not_found', importId };
    }
    throw error;
  }
}

