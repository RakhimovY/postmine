import { randomUUID } from 'node:crypto';
import { closeSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { ConfigError, creditCapField, envPath, fail, loadConfig, parseEnv, providerFields, readMarker, readPrivate } from './config.mjs';

async function prompt(fields, source) {
  if (!process.stdin.isTTY) fail(source, 'Use a terminal or pass --file PATH.');
  // Terminal mode disables echo. No output stream or history receives the answers.
  const terminal = createInterface({ input: process.stdin, terminal: true, historySize: 0 });
  const lines = [];
  try {
    process.stderr.write(`${fields[0]} (hidden) `);
    for await (const answer of terminal) {
      lines.push(`${fields[lines.length]}=${answer}`);
      if (lines.length === fields.length) return lines.join('\n');
      process.stderr.write(`\n${fields[lines.length]} (hidden) `);
    }
    fail(source, 'Cancelled.');
  } finally {
    terminal.close();
    process.stderr.write('\n');
  }
}

async function configure([provider, ...args]) {
  const [option, path] = args;
  const remove = option === '--remove' && args.length === 1;
  const fromFile = option === '--file' && args.length === 2 && path && !path.startsWith('-');
  if (!Object.hasOwn(providerFields, provider) || (args.length && !remove && !fromFile)) {
    fail('Usage', `pnpm selfhost:configure <${Object.keys(providerFields).join('|')}> [--file PATH | --remove]`);
  }
  const reads = provider === 'twitterapi';
  const fields = reads ? [...providerFields.twitterapi, creditCapField] : providerFields[provider];
  const source = `${provider.toUpperCase()} input`;
  const text = readPrivate(envPath);
  if (text === null) fail(envPath, 'Restore the installation backup or run pnpm selfhost:setup for a new installation.');
  const without = keys => text.replace(new RegExp(`^(?:${keys.join('|')})=.*(?:\\r?\\n|$)`, 'gm'), '');
  // Recovery may discard a broken cap, switch or browser key. Still validate unrelated settings.
  const recover = remove && ['official', 'publish', 'klipy', 'ai-openai', 'ai-google'].includes(provider);
  loadConfig(recover ? without(fields) : reads && remove ? without([creditCapField]) : text);
  let updated = without(fields);
  if (reads) updated = updated.replace(new RegExp(`^${readMarker}(?:\\r?\\n|$)`, 'gm'), '');
  let cap;
  if (!remove) {
    if (reads) {
      console.error('Choose a UTC daily limit for estimated X read credits across all accounts. Your provider may charge more.');
      console.error('A saved owner choice survives removal. Re-adding a key lets eligible requests spend again after pnpm selfhost:up.');
    }
    if (provider === 'klipy') console.error('Use a public KLIPY browser key only. Both the website and extension expose it.');
    if (provider === 'ai-openai' || provider === 'ai-google') console.error('Automatic work can spend provider credits when you open PostMine or run jobs. See docs/self-hosting.md.');
    if (provider === 'publish') console.error('Enter 1 to allow real X posts and replies. Stop jobs and review older due posts first. The next publish tick can send them and X may charge you.');
    if (provider === 'official') console.error('Set a shared UTC daily USD limit for estimated X API author analysis charges. X may bill more. Restoring this limit can resume saved choices.');
    const input = fromFile ? readPrivate(path, source) : await prompt(fields, source);
    if (input === null) fail(source, 'Supply an existing private file.');
    const values = parseEnv(input, source);
    if (Object.keys(values).length !== fields.length || !fields.every(key => Object.hasOwn(values, key))) {
      fail(source, `Supply only ${fields.join(' and ')}.`);
    }
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    updated = fields.map(key => `${key}=${values[key]}${newline}`).join('') + updated;
    if (reads) {
      cap = values[creditCapField];
      updated = readMarker + newline + updated;
    }
  }

  if (!remove) loadConfig(updated);
  // Keep the temporary file under the same .env*.local ignore rule as the destination.
  const temp = `.env.selfhost.${randomUUID()}.local`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, updated);
    renameSync(temp, envPath);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  } finally {
    closeSync(fd);
  }
  if (reads) {
    console.log(remove ? 'Local X data key and limit removed. Saved owner choices remain.'
      : `Local X data key saved with a limit of ${cap} estimated provider credits per UTC day.`);
    console.log('Run pnpm selfhost:up to apply the change. Startup makes no paid X reads.');
    if (!remove) console.log('Owners without a saved choice must confirm the read source in PostMine. After confirmation, opening PostMine can spend credits. See docs/self-hosting.md.');
  } else if (provider === 'klipy') {
    console.log('Run pnpm selfhost:up for web, then pnpm --dir extension build and reload the extension.');
  } else {
    console.log(`Local ${provider.toUpperCase()} configuration saved. Run pnpm selfhost:up to apply it.`);
  }
}

try {
  await configure(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : 'Could not read or update the private local files.');
  process.exitCode = 1;
}
