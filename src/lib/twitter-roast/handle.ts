import { parseHandleInput } from '@/lib/post-audit-runs/handle';



export function normalizeHandleInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const direct = parseHandleInput(trimmed);
  if (direct !== null) return direct;
  return parseHandleInput(`https://${trimmed}`);
}



export function toHandleFieldValue(raw: string): string {
  const canonical = normalizeHandleInput(raw);
  return canonical ?? raw.replace(/^[\s@]+/, '');
}
