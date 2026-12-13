export function isMissingColumn(
  error: { code?: string; message?: string } | null,
  column: string,
): boolean {
  const message = error?.message ?? '';
  return Boolean(error && message.includes(column) && (
    error.code === 'PGRST204' || error.code === '42703' || message.includes('does not exist')
  ));
}
