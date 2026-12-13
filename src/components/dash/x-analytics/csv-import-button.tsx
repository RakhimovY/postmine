'use client';




import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Upload } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import type { CsvResult } from '@/lib/x-analytics/csv-import';
import type { CsvValidationError } from '@/lib/x-analytics/types';

type Imported = Extract<CsvResult, { ok: true }>;
type ImportResponse = { import: Imported } | { error: string; errors?: CsvValidationError[] };

/** Errors that mean the file is not an X account_overview export at all (wrong file, not a bad value). */
const NOT_OVERVIEW = new Set(['missing_date_column', 'unknown_column', 'no_metric_columns', 'duplicate_column']);

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export function CsvImportButton({ disabled, onChanged }: { disabled: boolean; onChanged: () => void }) {
  const t = useTranslations('xAnalytics.csvImport');
  const tRoot = useTranslations('xAnalytics');
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const undo = async (importId: string) => {
    try {
      const response = await fetch('/api/x-analytics/csv/undo', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ importId }) });
      if (!response.ok) {
        const json = await response.json().catch(() => null) as { error?: string } | null;
        notify({ type: 'error', title: t(json?.error === 'later_import_overlaps' ? 'undoBlocked' : 'undoFailed'), id: 'x-csv-undo' });
        return;
      }
      notify({ type: 'success', title: t('undone') });
      onChanged();
    } catch {
      notify({ type: 'error', title: t('undoFailed'), id: 'x-csv-undo' });
    }
  };

  const reportImported = (result: Imported) => {
    if (result.noop || result.changed === 0) {
      notify({ type: 'info', title: t('nothingChanged') });
      return;
    }
    const warned = result.partialDates.length > 0 || result.createPostWarnings.length > 0;
    const description = <>
      {t('range', { from: result.dateFrom, to: result.dateTo, days: result.rowCount, fields: result.fields.length })}
      {result.partialDates.length > 0 ? <><br />{t('partial', { dates: result.partialDates.join(', ') })}</> : null}
      {result.createPostWarnings.map((warning) => <span key={warning.date}><br />{t('createPostWarning', { date: warning.date, file: warning.fileValue, stored: warning.storedValue })}</span>)}
    </>;
    const undoable = result.applied && result.importId !== null;
    notify({
      type: warned ? 'warning' : 'success',
      title: t('imported', { count: result.changed, handle: result.account.handle }),
      description,
      ...(undoable ? { action: { label: t('undo'), onClick: () => void undo(result.importId!) } } : {}),
    });
  };

  const reportFailed = (status: number, json: ImportResponse | null) => {
    if (status === 422 && json && 'errors' in json && json.errors && json.errors.length > 0) {
      const [first] = json.errors;
      const reason = t(`errors.${first!.code}`, { column: first!.column ?? '' });
      notify({
        type: 'error',
        title: t(json.errors.some((error) => NOT_OVERVIEW.has(error.code)) ? 'notOverview' : 'rejected'),
        description: first!.line === null ? reason : t('errors.atLine', { line: first!.line, message: reason }),
        id: 'x-csv-import',
      });
      return;
    }
    const title = status === 413 ? t('tooLarge') : status === 409 ? t('noAccount') : t('importFailed');
    notify({ type: 'error', title, id: 'x-csv-import' });
  };

  const importFile = async (file: File) => {
    setBusy(true);
    try {
      const response = await fetch('/api/x-analytics/csv/import', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ csv: await file.text() }) });
      const json = await response.json().catch(() => null) as ImportResponse | null;
      if (response.ok && json && 'import' in json) {
        reportImported(json.import);
        onChanged();
        return;
      }
      reportFailed(response.status, json);
    } catch {
      notify({ type: 'error', title: t('importFailed'), id: 'x-csv-import' });
    } finally {
      setBusy(false);
    }
  };

  return <>
    <input ref={input} type="file" accept=".csv,text/csv" hidden data-testid="csv-file-input" onChange={(event) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) void importFile(file);
    }} />
    <Button type="button" variant="secondary" size="S" disabled={disabled || busy} aria-busy={busy} onClick={() => input.current?.click()}>
      <Upload size={16} aria-hidden="true" />{tRoot('importCsv')}
    </Button>
  </>;
}
