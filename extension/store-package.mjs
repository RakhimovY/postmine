import { execFile } from 'node:child_process';
import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Refuses a store output that carries a development-only value or a manifest key. Only file paths are named. */
export async function assertStoreOutput(dir, forbiddenValues) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  if ('key' in manifest) throw new Error('The store manifest must not carry a key.');
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const bytes = await readFile(file);
    for (const value of forbiddenValues) {
      if (bytes.includes(value)) throw new Error(`The store build contains a development-only value in ${path.relative(dir, file)}.`);
    }
  }
}

/** Packages the store output directory as a zip with manifest.json at the root. */
export async function packageStoreZip(dir, zipName) {
  await rm(path.join(dir, zipName), { force: true });
  try {
    await run('zip', ['-X', '-D', '-q', '-r', zipName, '.', '-x', zipName], { cwd: dir });
  } catch {
    throw new Error('The store package needs the zip command to write the Chrome Web Store archive.');
  }
  return path.join(dir, zipName);
}
