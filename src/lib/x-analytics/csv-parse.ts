


import type { CsvField, CsvParseResult, CsvRow, CsvValidationError } from './types';

const HEADER_FIELDS: Readonly<Record<string, CsvField>> = {
  impressions: 'impressions',
  likes: 'likes',
  engagements: 'engagements',
  bookmarks: 'bookmarks',
  shares: 'shares',
  'new follows': 'new_follows',
  unfollows: 'unfollows',
  replies: 'replies',
  reposts: 'reposts',
  'profile visits': 'profile_visits',
  'create post': 'create_post',
  'video views': 'video_views',
  'media views': 'media_views',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DATE_RE = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4})$/;

/** RFC 4180 records: quoted fields, doubled quotes, LF or CRLF, optional trailing newline. */
function records(text: string): { cells: string[]; line: number }[] | null {
  const out: { cells: string[]; line: number }[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      if (ch === '\n') line += 1;
      cell += ch; i += 1; continue;
    }
    if (ch === '"') {
      if (cell.length > 0) return null; // a quote inside an unquoted field
      quoted = true; i += 1; continue;
    }
    if (ch === ',') { cells.push(cell); cell = ''; i += 1; continue; }
    if (ch === '\r' && text[i + 1] === '\n') i += 1;
    if (ch === '\n' || ch === '\r') {
      cells.push(cell);
      out.push({ cells, line: recordLine });
      cells = []; cell = ''; line += 1; recordLine = line; i += 1; continue;
    }
    cell += ch; i += 1;
  }
  if (quoted) return null;
  if (cell.length > 0 || cells.length > 0) {
    cells.push(cell);
    out.push({ cells, line: recordLine });
  }
  return out.filter((record) => !(record.cells.length === 1 && record.cells[0]!.trim() === ''));
}

/** `"Fri, Oct 2, 2026"` -> `2026-10-02`, or null when malformed or the weekday disagrees. */
export function parseExportDate(raw: string): string | null {
  const match = DATE_RE.exec(raw.trim());
  if (!match) return null;
  const month = MONTHS.indexOf(match[2]!);
  const day = Number(match[3]);
  const year = Number(match[4]);
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
  if (WEEKDAYS[date.getUTCDay()] !== match[1]) return null;
  return date.toISOString().slice(0, 10);
}

export function parseAccountOverviewCsv(text: string): CsvParseResult {
  const parsed = records(text.replace(/^\uFEFF/, ''));
  if (parsed === null) return { ok: false, errors: [{ code: 'bad_row_shape', line: null, column: null }] };
  if (parsed.length === 0) return { ok: false, errors: [{ code: 'empty_file', line: null, column: null }] };

  const errors: CsvValidationError[] = [];
  const header = parsed[0]!;
  let dateIndex = -1;
  const columns: { index: number; field: CsvField; label: string }[] = [];
  const seen = new Set<string>();
  header.cells.forEach((raw, index) => {
    const key = raw.trim().replace(/\s+/g, ' ').toLowerCase();
    const label = raw.trim();
    if (seen.has(key)) { errors.push({ code: 'duplicate_column', line: header.line, column: label }); return; }
    seen.add(key);
    if (key === 'date') { dateIndex = index; return; }
    const field = HEADER_FIELDS[key];
    if (!field) { errors.push({ code: 'unknown_column', line: header.line, column: label }); return; }
    columns.push({ index, field, label });
  });
  if (dateIndex === -1) errors.push({ code: 'missing_date_column', line: header.line, column: 'Date' });
  if (columns.length === 0 && errors.length === 0) errors.push({ code: 'no_metric_columns', line: header.line, column: null });
  if (errors.length > 0) return { ok: false, errors };

  const rows: CsvRow[] = [];
  const dates = new Set<string>();
  for (const record of parsed.slice(1)) {
    if (record.cells.length !== header.cells.length) {
      errors.push({ code: 'bad_row_shape', line: record.line, column: null });
      continue;
    }
    const date = parseExportDate(record.cells[dateIndex]!);
    if (date === null) {
      errors.push({ code: 'bad_date', line: record.line, column: header.cells[dateIndex]!.trim() });
      continue;
    }
    if (dates.has(date)) {
      errors.push({ code: 'duplicate_date', line: record.line, column: header.cells[dateIndex]!.trim() });
      continue;
    }
    dates.add(date);
    const values: CsvRow['values'] = {};
    for (const column of columns) {
      const raw = record.cells[column.index]!.trim();
      if (raw === '') continue;
      const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(value)) {
        errors.push({ code: 'bad_number', line: record.line, column: column.label });
        continue;
      }
      values[column.field] = value;
    }
    rows.push({ date, values });
  }
  if (errors.length > 0) return { ok: false, errors };
  if (rows.length === 0) return { ok: false, errors: [{ code: 'no_rows', line: null, column: null }] };
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return { ok: true, fields: columns.map((column) => column.field), rows };
}
