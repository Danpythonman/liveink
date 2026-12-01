// Bundles the browser component + demo and the Node server with esbuild.
import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

mkdirSync('dist/public', { recursive: true });
await build({
  entryPoints: { 'ink-canvas': 'src/client/index.ts', demo: 'demo/demo.ts' },
  outdir: 'dist/public', bundle: true, format: 'esm', target: ['es2020', 'safari15', 'chrome90', 'firefox90'],
  sourcemap: true, minify: false, logLevel: 'info',
});
await build({
  entryPoints: ['src/server/main.ts'], outfile: 'dist/server.js', bundle: true,
  platform: 'node', format: 'esm', packages: 'external', target: 'node22', logLevel: 'info',
});
cpSync('demo/index.html', 'dist/public/index.html');
