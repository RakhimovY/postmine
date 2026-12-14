export const SELFHOST_JOBS = [
  { path: '/api/cron/publish', schedule: '* * * * *', local: 'publish' },
  { path: '/api/cron/token-health', schedule: '0 6 * * *', local: 'db-only' },
  { path: '/api/cron/x-circle-shares-purge', schedule: '0 4 * * *', local: 'db-only' },
  { path: '/api/cron/x-analytics', schedule: '0 * * * *', local: 'analytics' },
  { path: '/api/cron/billing-reconcile', schedule: '*/10 * * * *', local: 'excluded' },
  { path: '/api/cron/spend-rollup', schedule: '30 1 * * *', local: 'db-only' },
  { path: '/api/cron/post-library-refresh', schedule: '0 4 * * 1', local: 'excluded' },
  { path: '/api/cron/product-updates', schedule: '0 5 * * *', local: 'disabled' },
  { path: '/api/cron/post-studio-writers', schedule: '*/5 * * * *', local: 'writers' },
  { path: '/api/cron/post-studio-retention', schedule: '15 3 * * *', local: 'db-only' },
] as const;

type Modes = { publish?: boolean; analytics?: boolean; writers?: boolean };

export function dueSelfHostPaths(now: Date, running: ReadonlySet<string>, modes: Modes = {}) {
  const minute = now.getUTCMinutes();
  return SELFHOST_JOBS.filter(({ local, schedule, path }) => {
    if (local === 'excluded' || local === 'disabled' || running.has(path)) return false;
    if (local !== 'db-only' && !modes[local]) return false;
    const [min, hour] = schedule.split(' ');
    return (hour === '*' || Number(hour) === now.getUTCHours())
      && (min === '*' || Number(min) === minute || (min === '*/5' && minute % 5 === 0));
  }).map(job => job.path);
}
