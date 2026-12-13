/** The slice of next-intl's formatter the billing UI uses. */
export interface BillingFormat {
  number(value: number, options?: Intl.NumberFormatOptions): string;
  dateTime(value: Date, options?: Intl.DateTimeFormatOptions): string;
}

/** USD for the catalog: whole dollars without cents, otherwise two decimals. */
export function formatUsd(format: BillingFormat, value: number): string {
  return format.number(value, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function formatDay(format: BillingFormat, iso: string): string {
  return format.dateTime(new Date(iso), { year: 'numeric', month: 'short', day: 'numeric' });
}

/** A caption date (founder round 12m correction): no year within 12 months of now, so the caption fits one line. */
export function formatCaptionDay(format: BillingFormat, iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const withinYear = Math.abs(date.getTime() - now.getTime()) <= 365 * 86_400_000;
  return format.dateTime(date, withinYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
}
