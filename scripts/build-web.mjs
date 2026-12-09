// Builds the page: web/ (TypeScript and JSX, written as the browser runs it)
// into dist/web/app.js and dist/web/app.css, which the server reads once and
// serves under names made of their own digests (src/site.ts).
//
// One file each, no chunks: the page is small, a browser keeps both for ever,
// and an installed app opens from its own copy without asking the network.
//
//   node scripts/build-web.mjs            build once
//   node scripts/build-web.mjs --watch    rebuild as files change (for the preview)
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, context } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = join(root, 'dist', 'web');
mkdirSync(outdir, { recursive: true });

const options = {
  entryPoints: { app: join(root, 'web', 'main.tsx') },
  outdir,
  bundle: true,
  format: 'esm',
  target: ['es2022', 'safari16', 'chrome110', 'firefox115'],
  minify: !process.argv.includes('--watch'),
  sourcemap: false,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  legalComments: 'none',
  logLevel: 'info',
  loader: { '.css': 'css', '.woff2': 'dataurl' },
};

if (process.argv.includes('--watch')) {
  const watching = await context(options);
  await watching.watch();
} else {
  await build(options);
}
