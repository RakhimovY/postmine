import { readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import ts from 'typescript';
import { assertNoPosthogInBundle, browserEnvironment, deriveLocalManifest, deriveStoreManifest, devExtensionId, parseExtensionConfiguration, parseStoreConfiguration, pinnedSupabaseOrigin, pinnedWebsiteOrigin, redirectUriFor, storeExtensionId } from './build-config.mjs';
import { assertStoreOutput, packageStoreZip } from './store-package.mjs';

const store = process.argv.includes('--store');
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(directory);
const dist = path.join(directory, store ? 'dist-store' : 'dist');
const baseManifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
let configuration;
let manifest;
let extensionId;
if (store) {
  // Store inputs come from the environment; a failure names the field, never the value. The output directory is git-ignored.
  configuration = parseStoreConfiguration(process.env);
  manifest = deriveStoreManifest(baseManifest, configuration);
  extensionId = storeExtensionId;
} else {
  let stand;
  try { stand = JSON.parse(await readFile(path.join(directory, 'config.local.json'), 'utf8')); }
  catch { throw new Error('Run pnpm selfhost:setup from the repository root to generate a valid extension/config.local.json.'); }
  configuration = parseExtensionConfiguration(stand);
  manifest = deriveLocalManifest(baseManifest);
  extensionId = devExtensionId;
}
const buildIdentity = { id: extensionId, redirectUri: redirectUriFor(extensionId) };
await rm(dist, { recursive: true, force: true });
await mkdir(path.join(dist, 'fonts'), { recursive: true });
await cp(path.join(root, 'src/app/fonts/inter/OFL.txt'), path.join(dist, 'fonts/Inter-OFL.txt'));
await cp(path.join(directory, 'licenses/ibm-plex-mono/OFL.txt'), path.join(dist, 'fonts/IBM-Plex-Mono-OFL.txt'));
await cp(path.join(root, 'public/brand/tunnel-light/mark-512.png'), path.join(dist, 'mark-512.png'));
 
for (const folder of ['chat-suggestions', 'chat-templates', 'tunnel-light']) {
  await cp(path.join(root, 'public/brand', folder), path.join(dist, 'brand', folder), { recursive: true });
}
await writeFile(path.join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2));

// Derive the exact seven native Inter face definitions and ordering from the actual source, not a copied stylesheet.
const fontSource = ts.createSourceFile('fonts.ts', await readFile(path.join(root, 'src/app/fonts.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
let fontCss = '';
let fontVariables = '';
let monoOptions;
for (const statement of fontSource.statements) {
  if (!ts.isVariableStatement(statement)) continue;
  for (const declaration of statement.declarationList.declarations) {
    const initializer = declaration.initializer;
    if (!initializer || !ts.isCallExpression(initializer) || !ts.isIdentifier(initializer.expression)) continue;
    const options = initializer.arguments[0];
    if (!options || !ts.isObjectLiteralExpression(options)) continue;
    if (initializer.expression.text === 'IBM_Plex_Mono') { monoOptions = options; continue; }
    if (initializer.expression.text !== 'localFont') continue;
    const values = {};
    let unicodeRange;
    for (const property of options.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const name = property.name.getText(fontSource);
      if (ts.isStringLiteral(property.initializer)) values[name] = property.initializer.text;
      if (name === 'declarations' && ts.isArrayLiteralExpression(property.initializer)) {
        for (const item of property.initializer.elements) {
          if (!ts.isObjectLiteralExpression(item)) continue;
          for (const entry of item.properties) if (ts.isPropertyAssignment(entry) && entry.name.getText(fontSource) === 'value' && ts.isStringLiteral(entry.initializer)) unicodeRange = entry.initializer.text;
        }
      }
    }
    if (!values.src || !values.variable || !unicodeRange) throw new Error('Unsupported native local font declaration.');
    const family = declaration.name.getText(fontSource);
    const filename = path.basename(values.src);
    await cp(path.join(root, 'src/app', values.src), path.join(dist, 'fonts', filename));
    fontCss += `@font-face{font-family:${family};src:url(fonts/${filename}) format('woff2');font-weight:${values.weight};font-style:${values.style};font-display:${values.display};unicode-range:${unicodeRange}}\n`;
    fontVariables += `${values.variable}:${family};`;
  }
}
if (!monoOptions) throw new Error('The native mono font declaration is missing.');
let monoWeights = [];
let monoVariable;
for (const property of monoOptions.properties) {
  if (!ts.isPropertyAssignment(property)) continue;
  const name = property.name.getText(fontSource);
  if (name === 'weight' && ts.isArrayLiteralExpression(property.initializer)) monoWeights = property.initializer.elements.map((element) => ts.isStringLiteral(element) ? element.text : '').filter(Boolean);
  if (name === 'variable' && ts.isStringLiteral(property.initializer)) monoVariable = property.initializer.text;
}
if (!monoWeights.length || !monoVariable) throw new Error('Unsupported native mono font declaration.');
const cache = path.join(directory, '.font-cache');
await mkdir(cache, { recursive: true });
const cssUrl = `https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@${monoWeights.join(';')}&display=swap`;
const cacheCss = path.join(cache, createHash('sha256').update(cssUrl).digest('hex') + '.css');
let monoCss;
try { monoCss = await readFile(cacheCss, 'utf8'); }
catch {
  const response = await fetch(cssUrl, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0 Chrome/141.0.0.0 Safari/537.36' } });
  if (!response.ok) throw new Error('Native public mono font CSS is unavailable.');
  monoCss = await response.text();
  await writeFile(cacheCss, monoCss);
}
for (const match of monoCss.matchAll(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g)) {
  const url = match[1];
  const filename = createHash('sha256').update(url).digest('hex') + '.woff2';
  const cached = path.join(cache, filename);
  let bytes;
  try { bytes = await readFile(cached); }
  catch {
    const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('Native public mono font bytes are unavailable.');
    bytes = new Uint8Array(await response.arrayBuffer());
    await writeFile(cached, bytes);
  }
  await writeFile(path.join(dist, 'fonts', filename), bytes);
  monoCss = monoCss.replaceAll(`url(${url})`, `url(fonts/${filename})`);
}
fontCss += monoCss;
fontCss += `\n:root{${fontVariables}${monoVariable}:"IBM Plex Mono";}\n`;
const globals = await postcss([tailwind({ base: root })]).process(await readFile(path.join(root, 'src/app/globals.css'), 'utf8'), { from: path.join(root, 'src/app/globals.css') });
const globalCss = fontCss + globals.css;
// app.css carries the shared menu, empty-state and drawer rules the website loads after globals.css (dashboard layout). Only the panel gets it: the content script's shadow styles stay on globals.css.
const appCss = await readFile(path.join(root, 'src/app/app.css'), 'utf8');
await writeFile(path.join(dist, 'globals.css'), globalCss + appCss);
const shadowCss = globalCss.replaceAll(/html:has\((\[data-app-scope\]\[data-app-theme(?:="(?:light|system)")?\])\)/g, ':host($1)').replaceAll(':root', ':host');

const lexicalFetchOwners = {
  [path.join(root, 'src/components/dash/composer/composer-client.ts')]: true,
  [path.join(root, 'src/components/dash/composer/ai-detection-client.ts')]: true,
  [path.join(root, 'src/components/dash/composer/ai/use-part-rewrite.ts')]: true,
  [path.join(root, 'src/components/dash/composer/media/images-client.ts')]: true,
  [path.join(root, 'src/components/dash/ai-credit-usage.tsx')]: true,
  [path.join(root, 'src/components/dash/queue/queue-client.ts')]: true,
};
const plugins = [{ name: 'postmine-native-host', setup(bundler) {
  bundler.onResolve({ filter: /dash-app-shell$/ }, (args) => args.importer === path.join(root, 'src/components/dash/composer/composer-surface.tsx') ? { path: path.join(directory, 'src/platform/dashboard.ts') } : undefined);
  bundler.onResolve({ filter: /^@\/lib\/analytics$/ }, () => ({ path: path.join(directory, 'src/platform/analytics.ts') }));
  bundler.onResolve({ filter: /posts-workspace\/chat\/use-post-images$/ }, () => ({ path: path.join(directory, 'src/platform/upload.ts') }));
  bundler.onResolve({ filter: /^server-only$/ }, () => { throw new Error('Server code cannot enter an extension bundle.'); });
  bundler.onLoad({ filter: /\.[cm]?tsx?$/ }, async (args) => {
    // parseStoreConfiguration admits only hosted origins. Keep the CSP's localhost literals out of the store package.
    if (store && args.path === path.join(root, 'src/lib/csp.ts')) return { contents: 'export function isSelfHostOriginPair() { return false; }' };
    if (!lexicalFetchOwners[args.path]) return undefined;
    const source = await readFile(args.path, 'utf8');
    return { contents: `import { extensionFetch as fetch } from ${JSON.stringify(path.join(directory, 'src/platform/transport.ts'))};\n${source}`, loader: args.path.endsWith('tsx') ? 'tsx' : 'ts' };
  });
} }];
// The panel bundle alone renders website tab pages: their Next-only imports resolve to the panel's own shims.
const panelShims = { name: 'panel-shims', setup(bundler) {
  const shim = (file) => path.join(directory, 'src/panel/shims', file);
  bundler.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: shim('next-navigation.ts') }));
  bundler.onResolve({ filter: /^@\/i18n\/navigation$/ }, () => ({ path: shim('i18n-navigation.tsx') }));
  bundler.onResolve({ filter: /^next\/image$/ }, () => ({ path: shim('next-image.tsx') }));
  bundler.onResolve({ filter: /\/about-me-profile-source$/ }, () => ({ path: shim('about-me-profile-source.ts') }));
} };
// Compile only these public browser constants; never import an ambient Node/provider environment.
const browserDefines = {
  __POSTMINE_CONFIG__: JSON.stringify(configuration),
  __POSTMINE_EXTENSION_IDENTITY__: JSON.stringify(buildIdentity),
  'process.env': JSON.stringify(browserEnvironment(configuration)),
};
for (const [name, entry, format] of [['background', 'background/index.ts', 'esm'], ['panel', 'panel/index.tsx', 'esm'], ['content', 'content/index.tsx', 'iife'], ['presence', 'site/index.ts', 'iife'], ['offscreen', 'offscreen/index.ts', 'esm']]) {
  const result = await build({ entryPoints: [path.join(directory, 'src', entry)], outfile: path.join(dist, `${name}.js`), bundle: true,
    format, platform: 'browser', target: 'chrome141', jsx: 'automatic', minify: true, metafile: true,
    tsconfig: path.join(directory, 'tsconfig.json'), conditions: ['browser'], alias: { '@': path.join(root, 'src') },
    define: browserDefines,
    loader: { '.module.css': 'local-css' }, plugins: name === 'panel' ? [...plugins, panelShims] : plugins, logLevel: 'warning' });
  assertNoPosthogInBundle(Object.keys(result.metafile.inputs));
  for (const input of Object.keys(result.metafile.inputs)) {
    if (/src\/app\/api\//.test(input) || /src\/lib\/services\/supabase(?:-server)?\.ts$/.test(input)) throw new Error('A website/server Supabase owner entered an extension bundle.');
  }
  if (name === 'content') {
    // Package the already-compiled styles: discovery never waits on a page-owned link load.
    const css = [shadowCss, await readFile(path.join(dist, 'content.css'), 'utf8')];
    const script = await readFile(path.join(dist, 'content.js'), 'utf8');
    await writeFile(path.join(dist, 'content.js'), `(() => { const __POSTMINE_CONTENT_CSS__ = ${JSON.stringify(css)};\n${script}\n})();`);
  }
}
// The website's width queries read the panel column, not the window: the frame spans the window while a dialog is open and the
// pages keep their phone layout. Each width @media becomes an @container query on the panel (body is the container for dialogs).
// A :root rule cannot match a container, so a width block's :root tokens (the phone type and space scale) move to the panel
// column itself. The panel is always phone width; a dialog portaled to body inherits the desktop :root tokens.
const panelWidthQueries = (css) => {
  const sheet = postcss.parse(css);
  sheet.walkAtRules('media', (media) => {
    if (!/\bwidth\b/.test(media.params)) return;
    const columnRules = [];
    media.walkRules((rule) => {
      if (rule.selector !== ':root') return;
      columnRules.push(rule.clone({ selector: '.extension-panel' }));
      rule.remove();
    });
    let anchor = media;
    for (const rule of columnRules) {
      anchor.after(rule);
      anchor = rule;
    }
    if (media.nodes?.length) {
      media.name = 'container';
      media.params = `panel ${media.params.trim()}`;
    } else media.remove();
  });
  return sheet.toString();
};
for (const name of ['globals.css', 'panel.css']) {
  const file = path.join(dist, name);
  await writeFile(file, panelWidthQueries(await readFile(file, 'utf8')));
}
await writeFile(path.join(dist, 'panel.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PostMine</title><link rel="stylesheet" href="globals.css"><link rel="stylesheet" href="panel.css"></head><body><div id="root"></div><script type="module" src="panel.js"></script></body></html>');
await writeFile(path.join(dist, 'offscreen.html'), '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PostMine microphone</title></head><body><p id="status">Allow microphone access for PostMine to use dictation.</p><script type="module" src="offscreen.js"></script></body></html>');
if (store) {
  // The store output must hold no development configuration: the stand origins, loopback, the dev id or the dev manifest key.
  // Vendored SDK defaults (@supabase/auth-js localhost:9999, its WebAuthn hostname check) are unreachable: the explicit production origin is always passed.
  await assertStoreOutput(dist, [pinnedWebsiteOrigin, pinnedSupabaseOrigin, '127.0.0.1', devExtensionId, baseManifest.key]);
  const zip = await packageStoreZip(dist, `postmine-extension-${manifest.version}.zip`);
  console.log(`PostMine store package built: ${path.relative(root, zip)}; store ID ${extensionId}; production website ${configuration.websiteOrigin}.`);
} else {
  console.log(`PostMine extension built: dev ID ${extensionId}; own stand ${configuration.websiteOrigin}; source-shared Composer, no website/server SDK owner.`);
}
