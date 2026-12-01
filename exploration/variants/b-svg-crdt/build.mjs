// Build script: bundles the browser component + demo, and the Node server, with esbuild.
import { build } from 'esbuild';
import { rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });

const common = { bundle: true, sourcemap: true, logLevel: 'info', target: 'es2022' };
const browser = { minify: true, legalComments: 'none' };

await Promise.all([
  // Reusable component as a single ESM file (yjs bundled in).
  build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/browser/ink-canvas.js', format: 'esm', platform: 'browser', ...browser }),
  // Demo page script (imports the component source).
  build({ ...common, entryPoints: ['demo/demo.ts'], outfile: 'dist/browser/demo.js', format: 'esm', platform: 'browser', ...browser }),
  // Reference server (dependencies stay in node_modules).
  build({
    ...common,
    entryPoints: ['server/main.ts'],
    outfile: 'dist/server/main.js',
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
  }),
]);
