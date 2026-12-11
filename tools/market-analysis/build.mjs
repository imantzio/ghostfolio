import { build } from 'esbuild';
import { copyFile, mkdir, writeFile, readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

import { BUILTIN_INDICATORS } from './indicators.mjs';
import {
  preserveQualifiedSymbols,
  preserveScalarMarkers
} from './pine-compat.mjs';

const target = 'dist/apps/client/assets/market-analysis';
// Reuse the pinned addon's published worker verbatim. Its supported createWorker
// hook lets the host make disposal final, including late data-fetch responses.
const addon = await readFile(
  'node_modules/@luxalgo/vela-pinets/dist/index.js',
  'utf8'
);
const marker = 'var worker_default = ';
const start = addon.indexOf(marker);
if (start < 0) throw new Error('Pinned PineTS adapter worker was not found');
const literal = addon
  .slice(start + marker.length, addon.indexOf('\n', start))
  .trim()
  .replace(/;$/, '');
if (!literal.startsWith("'") || !literal.endsWith("'"))
  throw new Error('Unexpected published PineTS worker format');
const workerSource = runInNewContext(literal, Object.create(null), {
  timeout: 2000
});
await mkdir(target, { recursive: true });
await build({
  entryPoints: ['tools/market-analysis/frame.mjs'],
  bundle: true,
  outfile: `${target}/frame.js`,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'eof',
  define: {
    __PINE_WORKER_SOURCE__: JSON.stringify(
      preserveScalarMarkers(preserveQualifiedSymbols(workerSource))
    )
  }
});
await copyFile('tools/market-analysis/index.html', `${target}/index.html`);
await writeFile(
  `${target}/indicators.json`,
  JSON.stringify(BUILTIN_INDICATORS)
);
