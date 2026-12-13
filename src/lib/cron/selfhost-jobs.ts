export const SELFHOST_JOBS = [
  { path: '/api/cron/publish', schedule: '* * * * *', local: 'blocked' },  
  { path: '/api/cron/token-health', schedule: '0 6 * * *', local: 'db-only' },
  { path: '/api/cron/x-circle-shares-purge', schedule: '0 4 * * *', local: 'db-only' },
  { path: '/api/cron/x-analytics', schedule: '0 * * * *', local: 'potentially-paid' },
  { path: '/api/cron/billing-reconcile', schedule: '*/10 * * * *', local: 'excluded' },
  { path: '/api/cron/spend-rollup', schedule: '30 1 * * *', local: 'db-only' },
  { path: '/api/cron/post-library-refresh', schedule: '0 4 * * 1', local: 'excluded' },
  { path: '/api/cron/product-updates', schedule: '0 5 * * *', local: 'disabled' },
  { path: '/api/cron/post-studio-writers', schedule: '*/5 * * * *', local: 'potentially-paid' },
  { path: '/api/cron/post-studio-retention', schedule: '15 3 * * *', local: 'db-only' },
] as const;

// All eligible jobs are daily. Match only this UTC minute, with no catch-up.
export function dueSelfHostPaths(now: Date, running: ReadonlySet<string>) {
  const schedule = `${now.getUTCMinutes()} ${now.getUTCHours()} * * *`;
  return SELFHOST_JOBS
    .filter(job => job.local === 'db-only' && job.schedule === schedule && !running.has(job.path))
    .map(job => job.path);
}
