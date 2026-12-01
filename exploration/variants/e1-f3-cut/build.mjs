// Bundles the component library, the demo and the server into dist/.
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await mkdir('dist/public', { recursive: true });

const target = ['es2020', 'safari15', 'chrome90', 'firefox90'];
// The fill worker is bundled first and inlined as a string (started from a Blob URL), so
// ink-canvas.js stays a single self-contained file.
const worker = await build({ entryPoints: ['src/core/fill-worker.ts'], bundle: true, format: 'iife', target, minify: true, write: false, logLevel: 'info' });
const workerSource = worker.outputFiles[0].text;
const virtualWorker = {
  name: 'virtual-fill-worker',
  setup(b) {
    b.onResolve({ filter: /^virtual:fill-worker$/ }, (a) => ({ path: a.path, namespace: 'fill-worker' }));
    b.onLoad({ filter: /.*/, namespace: 'fill-worker' }, () => ({ contents: workerSource, loader: 'text' }));
  },
};
const browser = { bundle: true, format: 'esm', target, sourcemap: true, minify: true, logLevel: 'info', plugins: [virtualWorker] };
await build({ ...browser, entryPoints: ['src/index.ts'], outfile: 'dist/public/ink-canvas.js' });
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
