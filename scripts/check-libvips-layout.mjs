// Proves installation layout only, NOT inclusion in a Vercel function bundle.
import assert from 'node:assert/strict';
import { lstatSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const imgRoot = join(root, 'node_modules', '@img');
const packages = readdirSync(imgRoot).filter((name) => name.startsWith('sharp-libvips-'));
assert(packages.length > 0, 'Missing @img/sharp-libvips-* package; install optional native dependencies');

for (const name of packages) {
  const binary = require.resolve(`@img/${name}/binary`);
  const binaryPath = relative(imgRoot, binary);
  assert(binaryPath.startsWith(`${name}${sep}lib${sep}`), `libvips must resolve under ${imgRoot}/${name}/lib: ${binary}`);
  let component = root;
  for (const part of relative(root, binary).split(sep)) {
    component = join(component, part);
    assert(!lstatSync(component).isSymbolicLink(), `Symlinked libvips path component: ${component}`);
  }
  assert(lstatSync(binary).isFile(), `Missing libvips binary: ${binary}`);
  console.log(`libvips installation layout OK: ${relative(root, binary)}`);
}
