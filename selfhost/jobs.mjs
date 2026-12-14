import { spawn } from 'node:child_process';
import { build } from 'esbuild';

const flags = process.argv.slice(2);
if (flags.some(flag => !['--analytics', '--writers'].includes(flag))) {
  console.error('Usage: pnpm selfhost:jobs [--analytics] [--writers]');
  process.exit(1);
}

// The runtime image has no checkout. Send code once, then keep stdin open
// as a lifetime signal even when Compose cannot forward terminal signals.
const { outputFiles } = await build({
  entryPoints: ['selfhost/jobs-runner.mjs'], bundle: true, platform: 'node', format: 'esm', write: false,
});
const bootstrap = `
  import { createInterface } from 'node:readline';
  const input = createInterface({ input: process.stdin });
  input.once('line', async line => {
    try {
      const { start } = await import('data:text/javascript;base64,' + line);
      start(input, process.argv.slice(1));
    } catch {
      console.error('Could not start local jobs.');
      process.exit(1);
    }
  });
`;
const child = spawn('sh', [
  'selfhost/compose.sh', '-f', 'selfhost/compose.web.yaml', 'exec', '-T',
  'web', 'node', '--input-type=module', '-e', bootstrap, '--', ...flags,
], { detached: true, stdio: ['pipe', 'inherit', 'inherit'] });
child.stdin.on('error', () => { process.exitCode = 1; });
child.stdin.write(Buffer.from(outputFiles[0].contents).toString('base64') + '\n');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.stdin.end());
child.on('exit', code => { process.exitCode = code ?? 1; });
