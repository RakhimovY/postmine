import { createServer } from 'node:net';
import { dueSelfHostPaths } from '../src/lib/cron/selfhost-jobs.ts';

export function jobModes(env, flags) {
  if (env.NEXT_PUBLIC_ORIGIN !== 'http://localhost:3004'
    || env.NEXT_PUBLIC_SUPABASE_URL !== 'http://localhost:54364'
    || !env.CRON_SECRET?.trim()) throw new Error('Local web configuration required');
  const analytics = flags.includes('--analytics');
  const writers = flags.includes('--writers');
  const cap = env.X_API_DAILY_CREDIT_CAP?.trim();
  if (analytics && (!env.SELFHOST_TWITTERAPI_KEY?.trim() || !/^\d+$/.test(cap ?? '')
    || !Number.isSafeInteger(Number(cap)) || Number(cap) <= 0)) {
    throw new Error('Analytics requires a read key and credit cap');
  }
  if (writers && !env.OPENAI_API_KEY?.trim()) throw new Error('Writers require a general model key');
  return { publish: env.SELFHOST_X_PUBLISH_ENABLED === '1', analytics, writers };
}

export function schedule(modes, secret, request = fetch, log = console.log) {
  const running = new Set();
  let last = Math.floor(Date.now() / 60000);
  let timer;

  async function dispatch(path) {
    running.add(path);
    try {
      const response = await request('http://127.0.0.1:3004' + path, {
        headers: { authorization: 'Bearer ' + secret }, redirect: 'error',
      });
      await response.body?.cancel();
      log(path, response.status);
    } catch {
      log(path, 'request failed');
    } finally {
      running.delete(path);
    }
  }

  function tick() {
    const now = Date.now();
    const minute = Math.floor(now / 60000);
    if (minute > last) {
      last = minute;
      for (const path of dueSelfHostPaths(new Date(now), running, modes)) void dispatch(path);
    }
    timer = setTimeout(tick, 60000 - now % 60000);
  }
  tick();
  return () => clearTimeout(timer);
}

export function start(input, flags) {
  const modes = jobModes(process.env, flags);
  // Linux abstract sockets are exclusive within the web network namespace
  // and disappear on exit, including after an abrupt termination.
  const lock = createServer(socket => socket.destroy());
  lock.on('error', () => {
    console.error('Cannot acquire jobs lock. Check for another runner.');
    process.exit(1);
  });
  lock.listen('\0postmine-local-jobs', () => {
    const stop = schedule(modes, process.env.CRON_SECRET);
    console.log('Local jobs active from next UTC minute', modes);
    const shutdown = () => {
      stop();
      // Retain exclusivity until in-flight fetches finish and Node exits.
      lock.unref();
    };
    if (input.closed) shutdown();
    else input.once('close', shutdown);
  });
}
