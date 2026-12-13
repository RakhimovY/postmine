/** "N minutes ago" under an hour, "N hours ago" under a day, then "N days ago". Every relative time on Post Studio uses this. */
export function relativeAgo(minutesAgo: number, locale: string): string {
  const ago = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
  if (minutesAgo < 60) return ago.format(-Math.floor(minutesAgo), 'minute');
  if (minutesAgo < 24 * 60) return ago.format(-Math.floor(minutesAgo / 60), 'hour');
  return ago.format(-Math.floor(minutesAgo / (24 * 60)), 'day');
}
