// Bundles the component library, the demo and the server into dist/.
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await mkdir('dist/public', { recursive: true });

const browser = { bundle: true, format: 'esm', target: ['es2020', 'safari15', 'chrome90', 'firefox90'], sourcemap: true, minify: true, logLevel: 'info' };
await build({ ...browser, entryPoints: ['src/index.ts'], outfile: 'dist/public/ink-canvas.js' });
await build({ ...browser, entryPoints: ['src/core/fill-worker.ts'], outfile: 'dist/public/ink-fill-worker.js' });
await build({ ...browser, entryPoints: ['demo/demo.ts'], outfile: 'dist/public/demo.js' });
await build({
  entryPoints: ['src/server/main.ts'],
  outfile: 'dist/server.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
});
await cp('demo/index.html', 'dist/public/index.html');
await cp('demo/demo.css', 'dist/public/demo.css');
