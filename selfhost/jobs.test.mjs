import { readFileSync } from 'node:fs';
import { afterEach, expect, test, vi } from 'vitest';
import { dueSelfHostPaths, SELFHOST_JOBS } from '../src/lib/cron/selfhost-jobs.ts';
import { jobModes, schedule } from './jobs-runner.mjs';

const local = {
  NEXT_PUBLIC_ORIGIN: 'http://localhost:3004',
  NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54364',
  CRON_SECRET: 'fixture',
};
const configured = {
  ...local, SELFHOST_TWITTERAPI_KEY: 'fixture-read', X_API_DAILY_CREDIT_CAP: '10',
  OPENAI_API_KEY: 'fixture-model', SELFHOST_X_PUBLISH_ENABLED: '1',
};
const all = jobModes(configured, ['--analytics', '--writers']);
const due = (time, modes) => dueSelfHostPaths(new Date('2026-01-05T' + time + ':00Z'), new Set(), modes);

afterEach(() => vi.useRealTimers());

test('matches hosted UTC times and keeps provider jobs excluded even on Monday', () => {
  expect(SELFHOST_JOBS.map(({ path, schedule }) => ({ path, schedule })))
    .toEqual(JSON.parse(readFileSync('vercel.json', 'utf8')).crons);
  expect(due('01:30')).toEqual(['/api/cron/spend-rollup']);
  expect(due('03:15')).toEqual(['/api/cron/post-studio-retention']);
  expect(due('06:00')).toEqual(['/api/cron/token-health']);
  expect(due('04:00', all)).toEqual(['/api/cron/publish', '/api/cron/x-circle-shares-purge',
    '/api/cron/x-analytics', '/api/cron/post-studio-writers']);
  expect(due('05:00', all)).toEqual(['/api/cron/publish', '/api/cron/x-analytics', '/api/cron/post-studio-writers']);
  expect(due('05:05', all)).toEqual(['/api/cron/publish', '/api/cron/post-studio-writers']);
  expect(due('05:06', all)).toEqual(['/api/cron/publish']);
});

test('requires local web config, exact publish switch and independent paid opt-ins', () => {
  expect(due('05:00', jobModes({ ...configured, SELFHOST_X_PUBLISH_ENABLED: 'true' }, []))).toEqual([]);
  expect(due('05:00', jobModes(configured, []))).toEqual(['/api/cron/publish']);
  expect(due('05:00', jobModes({ ...local, OPENAI_API_KEY: 'fixture' }, ['--writers'])))
    .toEqual(['/api/cron/post-studio-writers']);
  expect(jobModes(configured, ['--analytics']).writers).toBe(false);
  expect(() => jobModes({ ...local, CRON_SECRET: '' }, [])).toThrow();
  expect(() => jobModes({ ...local, NEXT_PUBLIC_ORIGIN: 'https://example.org' }, [])).toThrow();
  expect(() => jobModes({ ...local, SELFHOST_CHAT_OPENAI_KEY: 'fixture' }, ['--writers'])).toThrow();
  expect(() => jobModes(local, ['--analytics'])).toThrow();
  expect(() => jobModes({ ...configured, X_API_DAILY_CREDIT_CAP: '0' }, ['--analytics'])).toThrow();
});

test('waits for boundary, skips overlapping paths, never replays missed minutes and stops', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-01-05T03:58:59.900Z') });
  const pending = Promise.withResolvers();
  const request = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ status: 200 });
  const stop = schedule({ publish: true }, 'fixture', request, vi.fn());
  await vi.advanceTimersByTimeAsync(99);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60001);
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    'http://127.0.0.1:3004/api/cron/publish', 'http://127.0.0.1:3004/api/cron/x-circle-shares-purge',
  ]);
  pending.resolve({ status: 200 });
  vi.setSystemTime(Date.parse('2026-01-05T06:01:00Z'));
  await vi.advanceTimersByTimeAsync(60000);
  expect(request).toHaveBeenCalledTimes(3);
  stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(request).toHaveBeenCalledTimes(3);
});

test('keeps credentials on loopback, rejects redirects and never logs errors or bodies', async () => {
  vi.useFakeTimers({ now: 0 });
  const request = vi.fn().mockRejectedValueOnce(new Error('fixture')).mockResolvedValue({ status: 401, text: 'fixture' });
  const log = vi.fn();
  const stop = schedule({ publish: true }, 'fixture', request, log);
  await vi.advanceTimersByTimeAsync(120000);
  expect(request).toHaveBeenCalledWith('http://127.0.0.1:3004/api/cron/publish',
    { headers: { authorization: 'Bearer fixture' }, redirect: 'error' });
  expect(log.mock.calls).toEqual([['/api/cron/publish', 'request failed'], ['/api/cron/publish', 401]]);
  stop();
});
